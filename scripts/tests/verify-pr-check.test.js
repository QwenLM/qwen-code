/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FIDELITY_PROBE_SCHEMA,
  buildAssertionsFidelityAxes,
  buildAssertionsTransformRecord,
  measureFidelityTrees,
} from '../verify-pr-fidelity-probe.mjs';
import {
  DEFAULT_GUARD_MAX_AGE_SEC,
  GUARD_VERDICT_SCHEMA,
  REVIEW_COVERAGE_STATUSES,
  checkArtifacts,
  checkBoundary,
  checkExecutionRecord,
  checkGuardVerdict,
  checkMutationCoverage,
  checkReviewThreads,
  checkTrustClassification,
  containerNonceErrors,
  executionApprovalErrors,
  extractBlockingFindings,
  extractBlockingReviewItems,
  hasBlockingSeverityTag,
  isFilesystemRoot,
  reportMentionsReviewFinding,
} from '../../scripts/verify-pr-check.mjs';

const SCRIPT = fileURLToPath(
  new URL('../../scripts/verify-pr-check.mjs', import.meta.url),
);
const GUARD_SCRIPT = fileURLToPath(
  new URL('../../scripts/verify-pr-guard.mjs', import.meta.url),
);
const HEAD = 'b'.repeat(40);

// The container-local nonce plaintext and its hash. The gate record carries
// only the hash (R16-1); a round log must echo a container-nonce line whose
// value hashes to it for the checker to accept mode:"container".
const NONCE = '0123456789abcdef0123456789abcdef';
const NONCE_SHA256 = createHash('sha256').update(NONCE).digest('hex');
const GATE_RECORD = JSON.stringify({
  gate: 'require-isolation',
  passed: true,
  at: '2026-11-14T02:00:00.000Z',
  signals: ['container=qwen-verify', '/.dockerenv'],
  observed: ['/.dockerenv'],
  credentialFree: true,
  nonceSha256: NONCE_SHA256,
});
const TRUSTED_OWNER_TC = {
  prTrust: 'local-owner',
  executionClass: 'trusted-shared-kernel',
  headRefOid: HEAD,
};

// The publish lane now requires a host context (R5-12), so a ci-lane acceptance
// fixture must supply one alongside the record it is actually testing.
function publishLaneContextArgs() {
  const hostDir = mkdtempSync(join(tmpdir(), 'verify-pr-publish-ctx-'));
  tmpDirs.push(hostDir);
  const rev = writeEmptyReviewBinding(hostDir);
  const text = JSON.stringify({
    repo: 'QwenLM/qwen-code',
    pr: 18609,
    headRefOid: HEAD,
    reviewSha256: rev.reviewSha256,
    fidelityTriggerPaths: [],
  });
  const ctx = join(hostDir, 'pr.json');
  writeFileSync(ctx, text);
  return [
    '--context',
    ctx,
    '--context-sha256',
    createHash('sha256').update(text).digest('hex'),
    ...rev.reviewArgs,
  ];
}

const APPROVAL =
  'https://github.com/QwenLM/qwen-code/pull/17185#issuecomment-1234567890';
const EMPTY_REVIEW_TEXT = JSON.stringify({
  threads: [],
  changeRequests: [],
  reviewCount: 0,
  reviewBodies: [],
  issueCommentCount: 0,
  issueComments: [],
});
const EMPTY_REVIEW_SHA256 = createHash('sha256')
  .update(EMPTY_REVIEW_TEXT, 'utf8')
  .digest('hex');

function writeEmptyReviewBinding(parentDir, filename = 'review-threads.json') {
  const revPath = join(parentDir, filename);
  writeFileSync(revPath, EMPTY_REVIEW_TEXT);
  return {
    reviewSha256: EMPTY_REVIEW_SHA256,
    fidelityTriggerPaths: [],
    reviewArgs: [
      '--review-threads',
      revPath,
      '--review-threads-sha256',
      EMPTY_REVIEW_SHA256,
    ],
  };
}

function commentApproval(overrides = {}) {
  return {
    mode: 'waived',
    source: 'comment',
    by: 'maintainer',
    basis: 'maintainer-comment',
    permission: 'admin',
    approval: APPROVAL,
    comment: {
      id: 1234567890,
      bodySha256: 'a'.repeat(64),
    },
    head: HEAD,
    round: 1,
    registrationNonce: 'a2a2a24d-91c8-4c4b-9f87-2f62968a105a',
    reason: 'Java battery needs the host JDK',
    ...overrides,
  };
}

function localTrustApproval(overrides = {}) {
  return {
    mode: 'waived',
    source: 'local-trust',
    by: 'maintainer',
    basis: 'own-pr',
    permission: 'admin',
    head: HEAD,
    round: 1,
    reason: 'why',
    ...overrides,
  };
}

function validFiles(overrides = {}) {
  return {
    report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n# Report\n\n## Methodology\n\n**Boundary.** node:22-bookworm, --network none, credential-free.\n**Transform.** none.\n`,
    verdict: 'merge-ready\n',
    assertions: JSON.stringify({
      pass: 4,
      fail: 0,
      total: 4,
      transform: 'none',
    }),
    boundary: JSON.stringify({
      mode: 'container',
      detail: 'node:22-bookworm, --network none, credential-free',
    }),
    boundaryGate: GATE_RECORD,
    ...overrides,
  };
}

function check(overrides, evidence = ['01-ab-cells.png']) {
  return checkArtifacts({ files: validFiles(overrides), evidence });
}

let tmpDirs = [];
afterEach(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

function makeArtifactDir(files, evidence = []) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-pr-check-'));
  tmpDirs.push(dir);
  writeFileSync(join(dir, 'report.md'), files.report);
  writeFileSync(join(dir, 'verdict.txt'), files.verdict);
  writeFileSync(join(dir, 'assertions.json'), files.assertions);
  if (files.comment !== undefined) {
    writeFileSync(join(dir, 'comment.md'), files.comment);
  }
  if (files.boundary !== undefined) {
    writeFileSync(join(dir, 'boundary.json'), files.boundary);
  }
  if (files.boundaryGate !== undefined) {
    writeFileSync(join(dir, 'boundary-gate.json'), files.boundaryGate);
    // The battery echoes the container-local nonce into its logs (R16-1).
    writeFileSync(join(dir, 'harness.log'), `container-nonce: ${NONCE}\n`);
  }
  if (evidence.length > 0) {
    mkdirSync(join(dir, 'evidence'));
    for (const name of evidence) {
      writeFileSync(join(dir, 'evidence', name), 'png');
    }
  }
  return dir;
}

function prepareArtifactWitness(dir, snapshot, root = null) {
  const pr = snapshot.pr ?? snapshot.number;
  const name = `pr${pr}-verify-20261123-000000`;
  const context = JSON.stringify({
    repo: snapshot.repo,
    pr,
    baseRefOid: snapshot.baseRefOid ?? '0'.repeat(40),
    headRefOid: snapshot.headRefOid,
  });
  if (
    root &&
    dirname(dirname(dir)) === root &&
    basename(dir).startsWith(`pr${pr}-verify-`)
  ) {
    writeFileSync(join(dir, 'context.json'), context);
    return { dir, clone: root };
  }
  const clone = mkdtempSync(join(tmpdir(), 'verify-pr-prepared-host-'));
  tmpDirs.push(clone);
  const prepared = join(clone, 'tmp', name);
  mkdirSync(dirname(prepared), { recursive: true });
  cpSync(dir, prepared, { recursive: true });
  writeFileSync(join(prepared, 'context.json'), context);
  return { dir: prepared, clone };
}

describe('checkArtifacts', () => {
  it('accepts a consistent round', () => {
    const result = check({});
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.counts).toEqual({ pass: 4, fail: 0, total: 4 });
    expect(result.verdict).toBe('merge-ready');
  });

  // The publisher refuses this pair, and the local path had no equivalent:
  // a merge-ready report carrying failures is the shape that shipped once and
  // degraded to "no usable structured verdict".
  it('refuses merge-ready when an assertion failed', () => {
    const result = check({
      verdict: 'merge-ready\n',
      assertions: JSON.stringify({ pass: 3, fail: 1, total: 4 }),
    });
    expect(result.errors.join('\n')).toMatch(
      /merge-ready with 1 failed assertion/,
    );
  });

  it('accepts findings with a nonzero fail', () => {
    const result = check({
      verdict: 'findings\n',
      report: `findings · 3 passed · 1 failed · 4 total · ${HEAD}\n`,
      assertions: JSON.stringify({ pass: 3, fail: 1, total: 4 }),
    });
    expect(result.errors).toEqual([]);
  });

  it('requires the four verdict words and nothing else', () => {
    for (const word of ['merge-ready', 'findings', 'blocked', 'inconclusive']) {
      expect(
        check({
          verdict: `${word}\n`,
          report: `${word} · ${HEAD}\n\n## Methodology\n\n**Boundary.** test.\n**Transform.** none.\n`,
        }).errors,
      ).toEqual([]);
    }
    expect(check({ verdict: 'PASS\n' }).errors.join('\n')).toMatch(
      /verdict.txt must be exactly one of/,
    );
    expect(check({ verdict: 'merge-ready but\n' }).errors.join('\n')).toMatch(
      /verdict.txt must be exactly one of/,
    );
  });

  it('validates the assertion triple rather than each field alone', () => {
    const cases = [
      ['{"pass":4}', /non-negative integers pass, fail and total/],
      ['{"pass":"4","fail":0,"total":4}', /non-negative integers/],
      ['{"pass":4,"fail":-1,"total":3}', /non-negative integers/],
      ['{"pass":4,"fail":0,"total":0}', /total is 0/],
      ['{"pass":2,"fail":1,"total":4}', /inconsistent/],
      ['not json', /not valid JSON/],
      // JSON.parse accepts all three; the publisher's jq requires an object,
      // and a null artifact used to skip every count check and read as clean.
      ['null', /must be an object/],
      ['[]', /must be an object/],
      ['0', /must be an object/],
    ];
    for (const [assertions, message] of cases) {
      expect(check({ assertions }).errors.join('\n')).toMatch(message);
    }
  });

  it('reports missing and empty artifacts as errors', () => {
    const result = checkArtifacts({
      files: { report: null, verdict: '', assertions: ' ' },
      evidence: [],
    });
    expect(result.errors).toContain('report.md is missing');
    expect(result.errors).toContain('verdict.txt is empty');
    expect(result.errors).toContain('assertions.json is empty');
  });

  // A table is the claim, a capture is the witness; the contract calls these
  // mandatory whenever a harness ran, which a checker cannot know, so the
  // absence is a warning and the naming rule is what binds image to claim.
  it('warns about missing or misnamed evidence', () => {
    expect(check({}, []).warnings.join('\n')).toMatch(/no PNG capture/);
    expect(
      check({}, ['01-AB-Cells.PNG', '01_ab.png']).warnings.join('\n'),
    ).toMatch(/01-AB-Cells\.PNG is not a kebab-case caption/);
    expect(check({}, ['01_ab.png']).warnings.join('\n')).toMatch(
      /01_ab\.png is not a kebab-case caption/,
    );
  });

  it('warns when the report does not lead with its verdict and head', () => {
    const result = check({ report: '# Report\n\nbody\n' });
    expect(result.warnings.join('\n')).toMatch(/does not state "merge-ready"/);
    expect(result.warnings.join('\n')).toMatch(/40-character head OID/);
  });

  // Presence is not identity: a base OID is also 40 hex characters. With the
  // round snapshot at hand, the cited OID has to be the head it verified.
  it('warns when the report cites an OID other than the verified head', () => {
    const head = 'c'.repeat(40);
    const base = 'd'.repeat(40);
    const cites = (oid) =>
      `merge-ready · 1 passed · 0 failed · 1 total · ${oid}\n`;

    const correct = checkArtifacts({
      files: validFiles({ report: cites(head) }),
      evidence: [],
      expectedHead: head,
    });
    expect(correct.warnings.join('\n')).not.toContain(
      'does not name the verified head',
    );

    const other = checkArtifacts({
      files: validFiles({ report: cites(base) }),
      evidence: [],
      expectedHead: head,
    });
    expect(other.warnings.join('\n')).toContain(
      `does not name the verified head ${head}`,
    );
    expect(other.warnings.join('\n')).toContain('cites 1 other OID');
  });
});

// A round proved a repo test red on both arms, booked that red twice (head and
// its base control), and published `findings` while its own verdict line said
// neither reason was a defect in the PR. The prose taught how to prove a red
// environmental and never how to count it afterwards.
describe('failures ledger', () => {
  const withFailures = (
    failures,
    verdict = 'findings',
    fail = failures.length,
  ) =>
    check({
      verdict: `${verdict}\n`,
      report: `${verdict} · ${4 - fail} passed · ${fail} failed · 4 total · ${HEAD}\n`,
      assertions: JSON.stringify({ pass: 4 - fail, fail, total: 4, failures }),
    });

  it('refuses the exact shape that shipped: findings with only environment reds', () => {
    const result = withFailures(
      [
        { id: 'gh-config-dir-head', attribution: 'environment' },
        { id: 'gh-config-dir-base-aa', attribution: 'environment' },
      ],
      'findings',
      2,
    );
    expect(result.errors.join('\n')).toMatch(
      /findings with 2 failed assertions and none attributed to the PR \(environment\)/,
    );
    expect(result.errors.join('\n')).toMatch(/expected-red pass/);
  });

  it('accepts findings when a failure is attributed to the PR', () => {
    expect(
      withFailures([{ id: 'budget-halt', attribution: 'pr' }]).errors,
    ).toEqual([]);
    expect(
      withFailures([
        { id: 'budget-halt', attribution: 'pr' },
        { id: 'host-path', attribution: 'environment' },
      ]).errors,
    ).toEqual([]);
  });

  it('accepts inconclusive for a harness fault, which is the prescribed pairing', () => {
    expect(
      withFailures(
        [{ id: 'flaky-probe', attribution: 'harness' }],
        'inconclusive',
      ).errors,
    ).toEqual([]);
  });

  it('refuses blocked on a harness fault too', () => {
    expect(
      withFailures(
        [{ id: 'flaky-probe', attribution: 'harness' }],
        'blocked',
      ).errors.join('\n'),
    ).toMatch(/blocked with 1 failed assertion and none attributed to the PR/);
  });

  it('validates the ledger against the count and the vocabulary', () => {
    const cases = [
      ['not-an-array', /failures must be an array/],
      [
        [{ id: 'x', attribution: 'unknown' }],
        /need an id and an attribution of/,
      ],
      [[{ attribution: 'pr' }], /need an id and an attribution of/],
      [[{ id: '  ', attribution: 'pr' }], /need an id and an attribution of/],
      [[], /lists 0 failures but counts fail 1/],
    ];
    for (const [failures, message] of cases) {
      expect(withFailures(failures, 'findings', 1).errors.join('\n')).toMatch(
        message,
      );
    }
  });

  // A malformed ledger is not an absent one: "carries no ledger" sends the
  // reader looking in the wrong place, and the branch that skips that warning
  // must not then read a null attribution list.
  it('does not call a malformed ledger absent, and does not crash on it', () => {
    for (const failures of [
      'not-an-array',
      [{ id: 'x', attribution: 'nope' }],
      [],
    ]) {
      const result = withFailures(failures, 'findings', 1);
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.warnings.join('\n')).not.toMatch(
        /carries no failures ledger/,
      );
    }
  });

  it('warns rather than fails when an older round carries no ledger', () => {
    const result = check({
      verdict: 'findings\n',
      report: `findings · 3 passed · 1 failed · 4 total · ${HEAD}\n`,
      assertions: JSON.stringify({ pass: 3, fail: 1, total: 4 }),
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(/carries no failures ledger/);
  });

  it('accepts an empty ledger on a clean round', () => {
    const result = check({
      assertions: JSON.stringify({
        pass: 4,
        fail: 0,
        total: 4,
        transform: 'none',
        failures: [],
      }),
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });
});

// Rounds folded whole workspace suites into their own counts: "7737 scripted
// assertions" held a few dozen checks the round wrote. Suite results have a
// field of their own, and the triple counts what the round wrote.
describe('gates', () => {
  const GATES_ERROR = /gates must be an array of \{ suite, pass, fail \}/;
  const withGates = (
    gates,
    counts = { pass: 4, fail: 0, total: 4, transform: 'none' },
  ) =>
    check({
      assertions: JSON.stringify({ transform: 'none', ...counts, gates }),
    });

  it("accepts suite counts beside the round's own", () => {
    const result = withGates([
      { suite: 'cli acp-session', pass: 1290, fail: 2, skipped: 1 },
      { suite: 'core client', pass: 535, fail: 0 },
    ]);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(result.counts).toEqual({ pass: 4, fail: 0, total: 4 });
    // An empty list is a round that ran no suites: valid, and below the
    // size threshold it has nothing to warn about.
    const empty = withGates([]);
    expect(empty.errors).toEqual([]);
    expect(empty.warnings).toEqual([]);
  });

  it('refuses a malformed list without echoing the suite name', () => {
    for (const gates of [
      { cli: { pass: 1, fail: 0 } },
      [null],
      [{ pass: 1, fail: 0 }],
      [{ suite: '  ', pass: 1, fail: 0 }],
      [{ suite: 'x', pass: -1, fail: 0 }],
      [{ suite: 'x', pass: 1, fail: 0.5 }],
      [{ suite: 'x', pass: 1, fail: 0, skipped: '2' }],
      [{ suite: 'x', pass: 1, fail: 0, skipped: false }],
      [{ suite: 'x', pass: 1, fail: 0, skipped: null }],
      [{ suite: 'x', pass: '1', fail: 0 }],
    ]) {
      const result = withGates(gates);
      expect(result.errors.join('\n')).toMatch(GATES_ERROR);
    }
    // The publisher forwards error lines to its log; a suite name is
    // agent-chosen text.
    const named = withGates([
      { suite: '@everyone <!-- x -->', pass: -1, fail: 0 },
    ]);
    expect(named.errors.join('\n')).not.toContain('@everyone');
  });

  it('refuses counts beyond the safe integer range', () => {
    // Raw literals: JSON.stringify would turn 1e309 into null and hide the
    // overflow that the publisher's jq clamps to a finite double.
    const raw = (pass) =>
      check({
        assertions: `{"pass":4,"fail":0,"total":4,"transform":"none","gates":[{"suite":"x","pass":${pass},"fail":0}]}`,
      });
    for (const pass of ['1e309', '1e308', '9007199254740992']) {
      expect(raw(pass).errors.join('\n')).toMatch(GATES_ERROR);
    }
    expect(raw('9007199254740991').errors).toEqual([]);
  });

  it('calls a suite blank only when it is JSON whitespace', () => {
    // The publisher's jq tests the same class. trim() also calls U+FEFF
    // blank and jq's \S calls U+0085 blank, so with either one here the
    // checker would refuse a suite the publisher renders.
    expect(
      withGates([{ suite: ' \t\n\r', pass: 1, fail: 0 }]).errors.join('\n'),
    ).toMatch(GATES_ERROR);
    for (const suite of ['\u0085', '\ufeff']) {
      expect(withGates([{ suite, pass: 1, fail: 0 }]).errors).toEqual([]);
    }
  });

  it('warns when a suite-sized total comes with no gate results', () => {
    const big = check({
      assertions: JSON.stringify({
        pass: 1001,
        fail: 0,
        total: 1001,
        transform: 'none',
      }),
    });
    expect(big.errors).toEqual([]);
    expect(big.warnings.join('\n')).toMatch(
      /counts 1001 assertions and records no gate results/,
    );
    const edge = check({
      assertions: JSON.stringify({
        pass: 1000,
        fail: 0,
        total: 1000,
        transform: 'none',
      }),
    });
    expect(edge.warnings.join('\n')).not.toMatch(/records no gate results/);
    const split = withGates([{ suite: 'cli', pass: 1292, fail: 0 }], {
      pass: 1001,
      fail: 0,
      total: 1001,
    });
    expect(split.warnings.join('\n')).not.toMatch(/records no gate results/);
    // An empty list records no suites, so it must not silence the warning
    // either: folding suites in and writing [] is the same smell.
    const empty = withGates([], { pass: 1001, fail: 0, total: 1001 });
    expect(empty.errors).toEqual([]);
    expect(empty.warnings.join('\n')).toMatch(/records no gate results/);
    // Nor do entries that count nothing: a placeholder suite moved no test
    // out of the counts. Skipped tests are not results either.
    for (const gate of [
      { suite: 'placeholder', pass: 0, fail: 0 },
      { suite: 'cli', pass: 0, fail: 0, skipped: 12 },
    ]) {
      const hollow = withGates([gate], { pass: 1001, fail: 0, total: 1001 });
      expect(hollow.errors).toEqual([]);
      expect(hollow.warnings.join('\n')).toMatch(/records no gate results/);
    }
    const allRed = withGates([{ suite: 'cli', pass: 0, fail: 3 }], {
      pass: 1001,
      fail: 0,
      total: 1001,
    });
    expect(allRed.warnings.join('\n')).not.toMatch(/records no gate results/);
  });
});

// "Every production commit since the previous round was mutated on its own"
// shipped while two commits had no row. A coverage claim is universally
// quantified over an enumerable set, so it is checked against that set.
describe('checkMutationCoverage', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const C = 'c'.repeat(40);
  const matrix = (overrides = {}) =>
    JSON.stringify({
      coverageClaim: 'per-commit',
      productionCommits: [A, B, C],
      rows: [
        { id: 'M1', commit: A },
        { id: 'M2', commit: B },
        { id: 'M3', commit: C },
      ],
      ...overrides,
    });

  it('stays silent when the round makes no per-commit claim', () => {
    expect(checkMutationCoverage(null).errors).toEqual([]);
    expect(checkMutationCoverage('').errors).toEqual([]);
    expect(checkMutationCoverage('{"rows":[]}').errors).toEqual([]);
    expect(
      checkMutationCoverage(
        JSON.stringify({ coverageClaim: 'per-guard', rows: [] }),
      ).errors,
    ).toEqual([]);
  });

  it('accepts a claim every commit backs', () => {
    expect(checkMutationCoverage(matrix()).errors).toEqual([]);
  });

  // "Every commit was mutated" over no commits is vacuously true, and an
  // empty list is the cheapest enumeration to supply. It is also the one
  // incomplete list that satisfies the coverage check without this refusal.
  it('refuses a claim over an empty enumeration', () => {
    const result = checkMutationCoverage(
      matrix({ productionCommits: [], rows: [] }),
    );
    expect(result.errors.join('\n')).toMatch(
      /empty productionCommits list: a claim over an empty set is vacuously true/,
    );
    // The refusal has to recommend the recipe the skill actually teaches: the
    // one that cuts at the first parent drops the PR's own feature-merge
    // commits, which is the under-count this rule exists to prevent.
    expect(result.errors.join('\n')).toContain(
      'git log --no-merges <previous>..<head> --not <target>',
    );
    expect(result.errors.join('\n')).not.toContain('--first-parent');
    // Dropping the claim is the honest way out for a docs-only round.
    expect(
      checkMutationCoverage(JSON.stringify({ rows: [], productionCommits: [] }))
        .errors,
    ).toEqual([]);
  });

  it('names the commits that have no row', () => {
    const result = checkMutationCoverage(
      matrix({ rows: [{ id: 'M1', commit: A }] }),
    );
    expect(result.errors.join('\n')).toMatch(
      /2 of 3 production commits have no row/,
    );
    expect(result.errors.join('\n')).toContain(B);
    expect(result.errors.join('\n')).toContain(C);
  });

  it('matches abbreviated and full OIDs in either direction', () => {
    expect(
      checkMutationCoverage(
        matrix({
          productionCommits: [A.slice(0, 10)],
          rows: [{ id: 'M1', commit: A }],
        }),
      ).errors,
    ).toEqual([]);
    expect(
      checkMutationCoverage(
        matrix({
          productionCommits: [A],
          rows: [{ id: 'M1', commit: A.slice(0, 10) }],
        }),
      ).errors,
    ).toEqual([]);
  });

  it('refuses a claim with no enumeration, and a malformed matrix', () => {
    expect(
      checkMutationCoverage(
        matrix({ productionCommits: undefined }),
      ).errors.join('\n'),
    ).toMatch(/needs productionCommits\[\] from git log and rows\[\]/);
    expect(
      checkMutationCoverage(matrix({ rows: null })).errors.join('\n'),
    ).toMatch(/needs productionCommits\[\] from git log and rows\[\]/);
    expect(
      checkMutationCoverage(
        matrix({ productionCommits: ['zzzzzzz'] }),
      ).errors.join('\n'),
    ).toMatch(/must be hex commit ids/);
    expect(checkMutationCoverage('not json').errors).toContain(
      'mutations.json is not valid JSON',
    );
    expect(checkMutationCoverage('[]').errors).toContain(
      'mutations.json must be an object with rows',
    );
  });

  it('reaches the verdict through checkArtifacts, not just on its own', () => {
    const result = checkArtifacts({
      files: {
        ...validFiles(),
        mutations: matrix({ rows: [{ id: 'M1', commit: A }] }),
      },
      evidence: ['01-ab-cells.png'],
    });
    expect(result.errors.join('\n')).toMatch(/claims per-commit coverage but/);
  });
});

// Two local rounds on PR #16866 executed the whole battery on the
// maintainer's host with no isolation gate, no waiver, and no boundary line
// in the report: the isolation rule existed only as prose. The declaration
// is the artifact that makes a host round a visible exception.
describe('checkBoundary', () => {
  it('accepts a container declaration backed by a gate record', () => {
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'node:22-bookworm' }),
        GATE_RECORD,
      ).errors,
    ).toEqual([]);
  });

  // R10-20: a gate record whose only marker is a self-chosen container=
  // string carries no observed boundary, so it cannot back a container claim.
  it('refuses a declared-only record with the prepare-first recovery', () => {
    const declaredOnly = JSON.stringify({
      gate: 'require-isolation',
      passed: true,
      signals: ['container=my-laptop'],
      observed: [],
      credentialFree: true,
    });
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'my-laptop' }),
        declaredOnly,
      ).errors,
    ).toEqual([
      'boundary-gate.json records no observed boundary marker (/.dockerenv or /run/.containerenv): a declared container= string alone is not an observed boundary; for host/VM execution keep the delivered head/round registration, choose --execution host|vm explicitly, and rerun prepare with its approved approval arguments BEFORE the battery; never hand-write the declaration',
    ]);
    // A record with no observed field at all is refused too.
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'x' }),
        JSON.stringify({ gate: 'require-isolation', passed: true }),
      ).errors.join('\n'),
    ).toMatch(/no observed boundary marker/);
  });

  // R10-20: an attested VM uses its own mode behind the same maintainer
  // approval the waiver requires, plus an attestation of what was confirmed.
  it('accepts a vm declaration with approval and attestation', () => {
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'vm',
          by: 'maintainer',
          approval: APPROVAL,
          attestation: 'nothing mounted, no host credentials',
          reason: 'Java battery needs a VM',
        }),
      ).errors,
    ).toEqual([]);
  });

  it('refuses a vm declaration missing attestation or approval', () => {
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'vm',
          by: 'maintainer',
          approval: APPROVAL,
          reason: 'why',
        }),
      ).errors.join('\n'),
    ).toMatch(/mode vm needs a non-empty attestation/);
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'vm',
          by: 'maintainer',
          attestation: 'nothing mounted',
          reason: 'why',
        }),
      ).errors.join('\n'),
    ).toMatch(/mode vm needs approval/);
  });

  // The declaration is a value the round can mint for itself; the gate
  // record ties it to a gate run. Without one, container mode is refused.
  it('refuses a container declaration with no gate record', () => {
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'node:22-bookworm' }),
      ).errors.join('\n'),
    ).toMatch(/boundary-gate\.json is missing/);
    for (const gate of [
      '{',
      '[]',
      JSON.stringify({ gate: 'other', passed: true }),
      JSON.stringify({ gate: 'require-isolation', passed: false }),
    ]) {
      expect(
        checkBoundary(
          JSON.stringify({ mode: 'container', detail: 'node:22-bookworm' }),
          gate,
        ).errors.join('\n'),
      ).toMatch(/boundary-gate\.json/);
    }
  });

  it('accepts the CI lane gate record only under the publish invocation', () => {
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'CI verify lane' }),
        JSON.stringify({ gate: 'ci-lane', passed: true }),
        { publishLane: true },
      ).errors,
    ).toEqual([]);
    // A local round cannot claim the lane by writing the record itself.
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'CI verify lane' }),
        JSON.stringify({ gate: 'ci-lane', passed: true }),
      ).errors.join('\n'),
    ).toMatch(/does not record a passed isolation gate/);
  });

  it('accepts a waiver naming the maintainer, the approval and the reason', () => {
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'waived',
          by: 'maintainer',
          approval: APPROVAL,
          reason: 'Java battery needs the host JDK; approved in words',
        }),
      ).errors,
    ).toEqual([]);
  });

  it('refuses a waiver without a verifiable approval permalink', () => {
    for (const approval of [
      undefined,
      '',
      'approved in words',
      'https://github.com/QwenLM/qwen-code/pull/17185',
    ]) {
      expect(
        checkBoundary(
          JSON.stringify({
            mode: 'waived',
            by: 'maintainer',
            approval,
            reason: 'why',
          }),
        ).errors.join('\n'),
      ).toMatch(/mode waived needs approval/);
    }
  });

  // A git identity `Name <email>` is a filled-in value, not a placeholder.
  it('accepts a maintainer written as a git identity', () => {
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'waived',
          by: 'Wenshao <wenshao@example.com>',
          approval: APPROVAL,
          reason: 'why',
        }),
      ).errors,
    ).toEqual([]);
  });

  it.each([null, undefined, '', '   '])(
    'refuses a round without a declaration (%s)',
    (text) => {
      expect(checkBoundary(text).errors.join('\n')).toMatch(
        /boundary\.json is missing/,
      );
    },
  );

  it('refuses malformed JSON and non-object shapes', () => {
    expect(checkBoundary('{').errors).toContain(
      'boundary.json is not valid JSON',
    );
    for (const text of ['null', '[]', '"container"']) {
      expect(checkBoundary(text).errors).toContain(
        'boundary.json must be an object with a mode',
      );
    }
  });

  it('refuses an unknown mode', () => {
    expect(
      checkBoundary(JSON.stringify({ mode: 'host' })).errors.join('\n'),
    ).toMatch(/mode must be one of container \| microvm \| vm \| waived/);
  });

  it('refuses a container declaration without a detail', () => {
    for (const detail of [undefined, '', '  ', 42]) {
      expect(
        checkBoundary(
          JSON.stringify({ mode: 'container', detail }),
        ).errors.join('\n'),
      ).toMatch(/mode container needs a non-empty detail/);
    }
  });

  it('refuses a waiver missing the approver or the reason', () => {
    for (const waiver of [
      { mode: 'waived' },
      { mode: 'waived', by: 'maintainer' },
      { mode: 'waived', reason: 'why' },
      { mode: 'waived', by: ' ', reason: 'why' },
      { mode: 'waived', by: 'maintainer', reason: '' },
    ]) {
      expect(checkBoundary(JSON.stringify(waiver)).errors.join('\n')).toMatch(
        /mode waived needs non-empty by .* and reason/,
      );
    }
  });

  it('reaches the verdict through checkArtifacts, not just on its own', () => {
    const result = checkArtifacts({
      files: validFiles({ boundary: null }),
      evidence: ['01-ab-cells.png'],
    });
    expect(result.errors.join('\n')).toMatch(/boundary\.json is missing/);
  });

  // On the CI entry path the publish job writes the declaration after the
  // round finishes; a base-pinned skill still tells the round to self-check
  // before finishing, and that check must not see an error it cannot clear.
  it('warns instead of erroring when the publisher owns the declaration', () => {
    const result = checkArtifacts({
      files: validFiles({ boundary: null }),
      evidence: ['01-ab-cells.png'],
      publisherOwnsBoundary: true,
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(/CI entry path/);
  });

  it('still refuses a malformed declaration when the publisher owns it', () => {
    const result = checkArtifacts({
      files: validFiles({ boundary: '{' }),
      evidence: ['01-ab-cells.png'],
      publisherOwnsBoundary: true,
    });
    expect(result.errors.join('\n')).toMatch(/not valid JSON/);
  });

  // A declaration copied from the skill's template without filling it in
  // declares nothing; the <placeholder> shape is the tell.
  it('refuses unfilled template placeholders in either mode', () => {
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'container',
          detail: '<image, network policy, credential-free mount>',
        }),
      ).errors.join('\n'),
    ).toMatch(/detail still carries a <placeholder>/);
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'waived',
          by: '<maintainer>',
          reason: 'approved in words',
        }),
      ).errors.join('\n'),
    ).toMatch(/waived declaration still carries a <placeholder>/);
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'waived',
          by: 'shaojin.wensj',
          reason: '<why this round may run outside a boundary>',
        }),
      ).errors.join('\n'),
    ).toMatch(/waived declaration still carries a <placeholder>/);
  });
});

describe('boundary line in the report', () => {
  it('warns when there is no Methodology section', () => {
    const result = check({
      verdict: 'findings\n',
      assertions: JSON.stringify({
        pass: 3,
        fail: 1,
        total: 4,
        failures: [{ id: 'a1', attribution: 'pr' }],
      }),
      report: `findings · 3 passed · 1 failed · 4 total · ${HEAD}\n\n# Report\n`,
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(/has no Methodology section/);
  });

  it('warns when the Methodology does not open with the Boundary line', () => {
    const result = check({
      report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\nWe ran the battery.\n**Transform.** none.\n`,
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(
      /first line after the Methodology opening must be the \*\*Boundary\.\*\* line/,
    );
  });

  // A prose mention of the rule is not a declaration: the token search
  // this replaces passed a report that discussed the requirement while
  // reporting nothing about where the PR code ran.
  it('warns when the Boundary token appears only in prose', () => {
    const result = check({
      report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\nThe skill requires a **Boundary.** line; see the rule.\n`,
    });
    expect(result.warnings.join('\n')).toMatch(
      /first line after the Methodology opening must be the \*\*Boundary\.\*\* line/,
    );
  });

  it('stays quiet when the Boundary line opens the Methodology', () => {
    expect(check({}).warnings).toEqual([]);
  });

  // The skill's report structure prescribes the numbered bold label, not
  // an H2; a compliant report must not draw a permanent false warning.
  it('accepts the numbered **Methodology** label with a Boundary line', () => {
    const result = check({
      report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n8. **Methodology** — one paragraph.\n\n**Boundary.** node:22-bookworm, --network none.\n`,
    });
    expect(result.warnings).toEqual([]);
  });

  it('accepts the Boundary line on the numbered label line itself', () => {
    const result = check({
      report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n8. **Methodology** — **Boundary.** node:22-bookworm, --network none. The round ran the battery.\n`,
    });
    expect(result.warnings).toEqual([]);
  });

  it('warns when the label line only mentions the Boundary rule in prose', () => {
    const result = check({
      report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n8. **Methodology** — we discuss the **Boundary.** rule here.\n`,
    });
    expect(result.warnings.join('\n')).toMatch(
      /first line after the Methodology opening must be the \*\*Boundary\.\*\* line/,
    );
  });

  it('warns when the numbered label has no Boundary line after it', () => {
    const result = check({
      report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n8. **Methodology** — one paragraph.\n\nWe ran the battery.\n`,
    });
    expect(result.warnings.join('\n')).toMatch(
      /first line after the Methodology opening must be the \*\*Boundary\.\*\* line/,
    );
  });

  // The posted body is what the maintainer reads: the same disclosure
  // rule applies to comment.md, not only report.md.
  it('warns when the posted body has no Methodology section', () => {
    const result = check({
      comment: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n_— test-model via Qwen Code /verify-pr (v0.1.2; skill 0123456789ab)_\n`,
    });
    expect(result.warnings.join('\n')).toMatch(
      /comment\.md has no Methodology section/,
    );
  });

  it('stays quiet when the posted body opens its Methodology with Boundary', () => {
    const result = check({
      comment: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** node:22-bookworm, --network none.\n\n_— test-model via Qwen Code /verify-pr (v0.1.2; skill 0123456789ab)_\n`,
    });
    expect(result.warnings).toEqual([]);
  });
});

// Three rounds of PR #15984 opened with the title and the whole verdict
// paragraph merged into one `#` line. The Markdown is structurally valid;
// GitHub renders it as a single giant H1, a wall of bold text. The shape is
// a warning, not an error: a cosmetic defect must not make the CI publisher
// refuse an otherwise consistent verdict.
describe('verdict line shape', () => {
  const shippedLead = `# PR 15984 round 3 verification — **Verdict: merge-ready** — 63/63 scripted assertions passed, 0 failed. Verified head: \`${HEAD}\`.`;

  it('warns when the verdict paragraph is a heading, without failing the round', () => {
    const result = check({
      report: `${shippedLead}\n\n## Methodology\n\n**Boundary.** test boundary.\n**Transform.** none.\n`,
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(
      /report\.md opens with a heading carrying the verdict/,
    );
  });

  it('accepts the same line as a plain paragraph', () => {
    const result = check({
      report: `${shippedLead.slice(2)}\n\n## Methodology\n\n**Boundary.** test boundary.\n**Transform.** none.\n`,
    });
    expect(result.warnings).toEqual([]);
  });

  // The skill renders merge-ready with an at-a-glance ✅ inside the bold.
  // The checker reads the verdict word by substring, so the marker must
  // pass every shape check unchanged — on report.md and on comment.md.
  it('accepts the ✅ marker on a merge-ready verdict line', () => {
    const lead = shippedLead
      .slice(2)
      .replace('**Verdict: merge-ready**', '**Verdict: ✅ merge-ready**');
    const methodology =
      '\n\n## Methodology\n\n**Boundary.** test boundary.\n**Transform.** none.\n';
    const report = check({ report: `${lead}${methodology}` });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    const footer =
      '_— test-model via Qwen Code /verify-pr (v0.1.2; skill 0123456789ab)_';
    const comment = check({
      comment: `${lead}${methodology}\n${footer}\n`,
    });
    expect(comment.errors).toEqual([]);
    expect(comment.warnings).toEqual([]);
  });

  it('accepts a short title heading that carries no verdict', () => {
    const result = check({ report: `# Report\n\nmerge-ready · ${HEAD}\n` });
    expect(result.warnings.join('\n')).not.toMatch(/opens with a heading/);
  });

  it('warns on an over-long heading even without the verdict word', () => {
    const result = check({
      report: `# ${'t'.repeat(130)}\n\nmerge-ready · ${HEAD}\n`,
    });
    expect(result.warnings.join('\n')).toMatch(
      /opens with a heading of 132 characters/,
    );
  });

  it('keeps the shape verdicts under CRLF line endings', () => {
    const heading = check({ report: `${shippedLead}\r\n` });
    expect(heading.warnings.join('\n')).toMatch(
      /report\.md opens with a heading carrying the verdict/,
    );
    const plain = check({
      report: `${shippedLead.slice(2)}\r\n\r\n## Methodology\r\n\r\n**Boundary.** test boundary.\r\n`,
    });
    expect(plain.warnings).toEqual([]);
  });

  // GFM renders an ATX heading indented up to three spaces as a heading
  // (verified against the GitHub markdown API); four spaces are a code
  // block. The indent must not be a way around the shape check.
  it('warns on a verdict heading indented up to three spaces', () => {
    for (const indent of [' ', '  ', '   ']) {
      const result = check({ report: `${indent}${shippedLead}\n` });
      expect(result.warnings.join('\n')).toMatch(
        /report\.md opens with a heading carrying the verdict/,
      );
    }
    const codeBlock = check({ report: `    ${shippedLead}\n` });
    expect(codeBlock.warnings.join('\n')).not.toMatch(/opens with a heading/);
  });
});

// report.md deliberately carries no footer — both publish paths append it at
// comment time — so the footer is checkable only on comment.md, the exact
// body a local round posts. All three PR #15984 rounds shipped without it.
describe('comment.md footer', () => {
  const footer =
    '_— test-model via Qwen Code /verify-pr (v0.1.2; skill 0123456789ab)_';
  const body = `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** test boundary.\n`;

  it('accepts a body ending in the resolved footer', () => {
    const result = check({ comment: `${body}\n${footer}\n` });
    expect(result.warnings).toEqual([]);
  });

  // PR #16002 review: a Windows-authored comment.md with CRLF line endings
  // failed the anchored footer regex on the stray \r, and the local publish
  // gate sent a valid artifact back for unnecessary repair. GitHub renders
  // CRLF and LF identically; the checker has to agree.
  it('accepts the same footer with CRLF line endings (LF/CRLF parity)', () => {
    const lf = check({ comment: `${body}\n${footer}\n` });
    const crlf = check({
      comment: `${body}\n${footer}\n`.replace(/\n/g, '\r\n'),
    });
    expect(lf.warnings).toEqual([]);
    expect(crlf.warnings).toEqual([]);
  });

  it('still flags a missing footer and a heading lead under CRLF', () => {
    const missing = check({ comment: body.replace(/\n/g, '\r\n') });
    expect(missing.warnings.join('\n')).toMatch(
      /does not end with the attribution footer/,
    );
    const heading = check({
      comment: `# PR 15984 round 3 verification — **Verdict: merge-ready** — ${HEAD}\r\n\r\n${footer}\r\n`,
    });
    expect(heading.warnings.join('\n')).toMatch(
      /comment\.md opens with a heading carrying the verdict/,
    );
  });

  it('warns when the footer is missing', () => {
    const result = check({ comment: body });
    expect(result.errors).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(
      /comment\.md does not end with the attribution footer/,
    );
  });

  it('warns on a malformed footer', () => {
    for (const bad of [
      '_— test-model via Qwen Code /verify-pr (v0.1.2; skill xyz)_',
      '_— test-model via Qwen Code /verify-pr (0.1.2; skill 0123456789ab)_',
      '— test-model via Qwen Code /verify-pr (v0.1.2; skill 0123456789ab)',
    ]) {
      const result = check({ comment: `${body}\n${bad}\n` });
      expect(result.warnings.join('\n')).toMatch(
        /does not end with the attribution footer/,
      );
    }
  });

  it('checks the lead shape on the posted body too', () => {
    const result = check({
      comment: `# PR 15984 round 3 verification — **Verdict: merge-ready** — ${HEAD}\n\n${footer}\n`,
    });
    expect(result.warnings.join('\n')).toMatch(
      /comment\.md opens with a heading carrying the verdict/,
    );
  });

  it('stays silent when the round has no comment.md, which the workflow never writes', () => {
    expect(check({}).warnings).toEqual([]);
  });
});

// The CLI is the path a maintainer runs, so the exit codes are the contract.
describe.skipIf(process.platform === 'win32')('check (CLI)', () => {
  // Hermetic: the skill's own container recipe sets QWEN_VERIFY_CONTEXT,
  // which flips the boundary rule to the publisher-owned warning path —
  // inheriting it would red these local-semantics tests in that boundary.
  const run = (dir) =>
    spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });
  const hostFile = (name, text) => {
    const root = mkdtempSync(join(tmpdir(), 'verify-pr-check-host-'));
    tmpDirs.push(root);
    const path = join(root, name);
    writeFileSync(path, text);
    return path;
  };

  it('downgrades an absent declaration to a warning under QWEN_VERIFY_CONTEXT', () => {
    const dir = makeArtifactDir(validFiles({ boundary: undefined }), [
      '01-ab-cells.png',
    ]);
    const ci = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '/verify-context/pr.json' },
    });
    expect(ci.status).toBe(0);
    expect(ci.stdout).toMatch(/warn.*CI entry path/);
    const local = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });
    expect(local.status).toBe(1);
    expect(local.stdout).toMatch(/boundary\.json is missing/);
  });

  // A whitespace-only declaration is absent for the publisher-owned
  // downgrade too: the trim() that keeps the two paths agreeing is load-
  // bearing, not cosmetic.
  it('downgrades a whitespace-only declaration on the CI entry path', () => {
    const dir = makeArtifactDir(validFiles({ boundary: '   ' }), [
      '01-ab-cells.png',
    ]);
    const ci = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '/verify-context/pr.json' },
    });
    expect(ci.status).toBe(0);
    expect(ci.stdout).toMatch(/warn.*CI entry path/);
  });

  // A host round cannot claim the CI lane by writing the record itself:
  // only the publish job's --publish-lane invocation honors ci-lane.
  it('refuses a self-minted ci-lane record locally, accepts it under --publish-lane', () => {
    const dir = makeArtifactDir(
      validFiles({
        boundaryGate: JSON.stringify({ gate: 'ci-lane', passed: true }),
      }),
      ['01-ab-cells.png'],
    );
    const local = run(dir);
    expect(local.status).toBe(1);
    expect(local.stdout).toMatch(/does not record a passed isolation gate/);
    const publish = spawnSync(
      process.execPath,
      [SCRIPT, '--publish-lane', ...publishLaneContextArgs(), dir],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(publish.status).toBe(0);
    expect(publish.stdout).toContain(
      'ok: verdict=merge-ready (4 passed · 0 failed · 4 total)',
    );
  });

  // The artifact directory is writable by the PR code the round executed:
  // a directory in place of an artifact must degrade to a clean refusal,
  // not crash with EISDIR before any check runs — and an unreadable
  // artifact is reported as unreadable, not silently treated as absent.
  it('refuses a directory in place of boundary.json instead of crashing', () => {
    const dir = makeArtifactDir(validFiles({ boundary: undefined }), [
      '01-ab-cells.png',
    ]);
    mkdirSync(join(dir, 'boundary.json'));
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/boundary\.json is unreadable/);
    expect(result.stderr).not.toMatch(/EISDIR/);
  });

  it('refuses a directory in place of report.md instead of crashing', () => {
    const dir = makeArtifactDir(validFiles(), ['01-ab-cells.png']);
    unlinkSync(join(dir, 'report.md'));
    mkdirSync(join(dir, 'report.md'));
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/report\.md is unreadable/);
    expect(result.stderr).not.toMatch(/EISDIR/);
  });

  // A damaged optional artifact must not silently drop its check: an
  // unreadable mutations.json is an error, not a free pass.
  it('refuses an unreadable mutations.json instead of dropping its check', () => {
    const dir = makeArtifactDir(validFiles(), ['01-ab-cells.png']);
    // A directory at the reserved name is unreadable; the file's content
    // is irrelevant to this case, so plant the directory directly.
    mkdirSync(join(dir, 'mutations.json'));
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/mutations\.json is unreadable/);
  });

  it('exits 0 on a consistent round and 1 on a contradiction', () => {
    const ok = run(makeArtifactDir(validFiles(), ['01-ab-cells.png']));
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(
      'ok: verdict=merge-ready (4 passed · 0 failed · 4 total)',
    );

    const bad = run(
      makeArtifactDir(
        validFiles({
          assertions: JSON.stringify({ pass: 3, fail: 1, total: 4 }),
        }),
      ),
    );
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain('error merge-ready with 1 failed assertion');
    expect(bad.stdout).toContain('failed: verdict=merge-ready');
  });

  // The CI publisher parses the last stdout line; shape and footer warnings
  // must stay above it and keep the exit code at 0.
  it('warns without failing when comment.md lacks the footer', () => {
    const dir = makeArtifactDir(
      validFiles({ comment: `merge-ready · ${HEAD}\n` }),
      ['01-ab-cells.png'],
    );
    const result = run(dir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'warn  comment.md does not end with the attribution footer',
    );
    expect(result.stdout).toContain(
      'ok: verdict=merge-ready (4 passed · 0 failed · 4 total)',
    );
  });

  // The reviewer's CLI probe: the same valid footer, only the line endings
  // changed to CRLF, must not produce the footer warning.
  it('accepts a CRLF comment.md with a valid footer end to end', () => {
    const dir = makeArtifactDir(
      validFiles({
        comment: `merge-ready · ${HEAD}\r\n\r\n_— test-model via Qwen Code /verify-pr (v0.26.4; skill 0123456789ab)_\r\n`,
      }),
      ['01-ab-cells.png'],
    );
    const result = run(dir);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain(
      'does not end with the attribution footer',
    );
    expect(result.stdout).toContain(
      'ok: verdict=merge-ready (4 passed · 0 failed · 4 total)',
    );
  });

  it('names the legacy snapshot when the round has none', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-pr-check-snapshot-'));
    tmpDirs.push(root);
    const artifacts = join(root, 'tmp', 'pr7-verify-20261026-120000');
    mkdirSync(join(artifacts, 'evidence'), { recursive: true });
    mkdirSync(join(root, 'tmp', 'verify-context'), { recursive: true });
    const head = 'e'.repeat(40);
    const base = 'f'.repeat(40);
    writeFileSync(
      join(root, 'tmp', 'verify-context', 'pr7.json'),
      JSON.stringify({ number: 7, headRefOid: head }),
    );
    writeFileSync(join(artifacts, 'verdict.txt'), 'merge-ready\n');
    writeFileSync(
      join(artifacts, 'assertions.json'),
      JSON.stringify({ pass: 1, fail: 0, total: 1, transform: 'none' }),
    );
    writeFileSync(
      join(artifacts, 'boundary.json'),
      JSON.stringify({ mode: 'container', detail: 'test boundary' }),
    );
    writeFileSync(join(artifacts, 'boundary-gate.json'), GATE_RECORD);
    writeFileSync(
      join(artifacts, 'harness.log'),
      `container-nonce: ${NONCE}\n`,
    );
    writeFileSync(
      join(artifacts, 'report.md'),
      `merge-ready · 1 passed · 0 failed · 1 total · ${base}\n\n## Methodology\n\n**Boundary.** test boundary.\n**Transform.** none.\n`,
    );

    const result = spawnSync(process.execPath, [SCRIPT, artifacts], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`does not name the verified head ${head}`);
    expect(result.stdout).toContain(
      join(root, 'tmp', 'verify-context', 'pr7.json'),
    );

    for (const snapshot of ['{', '{}']) {
      writeFileSync(join(artifacts, 'context.json'), snapshot);
      const unreadable = run(artifacts);
      expect(unreadable.status).toBe(0);
      expect(unreadable.stdout).toContain(join(artifacts, 'context.json'));
      expect(unreadable.stdout).toContain('fell back to presence-only');
      expect(unreadable.stdout).not.toContain(
        `does not name the verified head ${head}`,
      );
    }
  });

  it('exits 2 without a directory and 1 on a missing one', () => {
    expect(
      spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8' }).status,
    ).toBe(2);
    expect(run(join(tmpdir(), 'verify-pr-check-does-not-exist')).status).toBe(
      1,
    );
  });

  // The artifact directory is writable by the PR code the round just ran, so
  // its own context.json cannot pin the head. --context reads a copy the round
  // never saw and must not fall back to the writable one.
  it('pins the head from a host-held snapshot over the artifact copy', () => {
    const dir = makeArtifactDir(validFiles(), ['01-ab-cells.png']);
    writeFileSync(
      join(dir, 'context.json'),
      JSON.stringify({ headRefOid: 'e'.repeat(40) }),
    );
    const hostDir = mkdtempSync(join(tmpdir(), 'verify-pr-host-pin-'));
    tmpDirs.push(hostDir);
    const rev = writeEmptyReviewBinding(hostDir);
    const hostSnapshot = join(hostDir, 'pr.json');
    writeFileSync(
      hostSnapshot,
      JSON.stringify({
        headRefOid: HEAD,
        reviewSha256: rev.reviewSha256,
        fidelityTriggerPaths: [],
        trustClassification: TRUSTED_OWNER_TC,
      }),
    );

    const pinned = spawnSync(
      process.execPath,
      [SCRIPT, '--context', hostSnapshot, ...rev.reviewArgs, dir],
      { encoding: 'utf8' },
    );
    expect(pinned.status).toBe(0);
    expect(pinned.stdout).toContain(`head source: ${hostSnapshot}`);
    expect(pinned.stdout).not.toContain('does not name the verified head');

    const artifactOnly = run(dir);
    expect(artifactOnly.status).toBe(0);
    expect(artifactOnly.stdout).toContain('does not name the verified head');
  });

  it('refuses an unusable --context instead of falling back', () => {
    const dir = makeArtifactDir(validFiles(), ['01-ab-cells.png']);
    // Seed a usable writable copy: a fallback regression would exit 0 here
    // and print its head source, so the exit-1 assertion pins the property.
    writeFileSync(
      join(dir, 'context.json'),
      JSON.stringify({ headRefOid: HEAD }),
    );
    const empty = join(tmpdir(), `verify-pr-host-empty-${Date.now()}.json`);
    tmpDirs.push(empty);
    writeFileSync(empty, '{}');
    for (const snapshot of [join(tmpdir(), 'verify-pr-no-such.json'), empty]) {
      const result = spawnSync(
        process.execPath,
        [SCRIPT, '--context', snapshot, dir],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--context');
      expect(result.stdout).not.toContain('head source:');
    }
  });

  it('exits 2 for an unknown option or a missing --context value', () => {
    const dir = makeArtifactDir(validFiles(), ['01-ab-cells.png']);
    expect(
      spawnSync(process.execPath, [SCRIPT, '--bogus', dir], {
        encoding: 'utf8',
      }).status,
    ).toBe(2);
    expect(
      spawnSync(process.execPath, [SCRIPT, '--context'], {
        encoding: 'utf8',
      }).status,
    ).toBe(2);
    // A forgotten --context turns the snapshot into a second positional:
    // refuse instead of silently using the artifact's writable copy.
    const hostSnapshot = join(tmpdir(), `verify-pr-host-${Date.now()}.json`);
    tmpDirs.push(hostSnapshot);
    writeFileSync(hostSnapshot, JSON.stringify({ headRefOid: HEAD }));
    expect(
      spawnSync(process.execPath, [SCRIPT, dir, hostSnapshot], {
        encoding: 'utf8',
      }).status,
    ).toBe(2);
  });

  // A PR-writable path named evidence may be a regular file: the read
  // must degrade to the documented refusal, not crash out of the CLI.
  it('refuses a regular file in place of evidence/ instead of crashing', () => {
    const dir = makeArtifactDir(validFiles());
    writeFileSync(join(dir, 'evidence'), 'not a directory');
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/evidence\/ is unreadable/);
    expect(result.stderr).not.toMatch(/ENOTDIR/);
    // The empty-evidence warning must not also fire: the directory is
    // unreadable, not empty.
    expect(result.stdout).not.toMatch(/holds no PNG capture/);
  });

  // The waiver's approval permalink must cite this round's PR when the
  // snapshot carries the coordinates — any owner/repo/number is not enough.
  it('checks the approval permalink against the round coordinates', () => {
    const waiver = (approval) =>
      validFiles({
        boundary: JSON.stringify({
          mode: 'waived',
          by: 'maintainer',
          approval,
          reason: 'Java battery needs the host JDK',
        }),
        report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** host, maintainer-approved waiver for the Java battery.\n**Transform.** none.\n`,
      });
    const dir = makeArtifactDir(
      waiver('https://github.com/torvalds/linux/issues/1#issuecomment-1'),
      ['01-ab-cells.png'],
    );
    // The coordinates must come from the HOST-HELD snapshot passed as
    // --context — the invocation the skill's step 7 prescribes.
    const hostSnapshot = join(tmpdir(), `verify-pr-coords-${Date.now()}.json`);
    tmpDirs.push(hostSnapshot);
    writeFileSync(
      hostSnapshot,
      JSON.stringify({ repo: 'QwenLM/qwen-code', pr: 17185, headRefOid: HEAD }),
    );
    const withContext = (snapshot) =>
      spawnSync(process.execPath, [SCRIPT, '--context', snapshot, dir], {
        encoding: 'utf8',
        env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
      });
    const foreign = withContext(hostSnapshot);
    expect(foreign.status).toBe(1);
    expect(foreign.stdout).toMatch(
      /approval permalink cites torvalds\/linux#1, not this round's QwenLM\/qwen-code#17185/,
    );
    // The matching permalink passes only against prepare's host-held approval
    // and its digest, not against the approval-shaped artifact alone.
    const approval = commentApproval();
    writeFileSync(join(dir, 'boundary.json'), JSON.stringify(approval));
    const revDir = mkdtempSync(join(tmpdir(), 'verify-pr-rev-1516-'));
    tmpDirs.push(revDir);
    const rev = writeEmptyReviewBinding(revDir);
    const trustedText = JSON.stringify({
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      headRefOid: HEAD,
      reviewSha256: rev.reviewSha256,
      fidelityTriggerPaths: [],
      trustClassification: TRUSTED_OWNER_TC,
      executionApproval: approval,
    });
    writeFileSync(hostSnapshot, trustedText);
    const prepared = prepareArtifactWitness(dir, JSON.parse(trustedText));
    const matching = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--context',
        hostSnapshot,
        '--context-root',
        prepared.clone,
        '--context-sha256',
        createHash('sha256').update(trustedText).digest('hex'),
        ...rev.reviewArgs,
        prepared.dir,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
      },
    );
    expect(matching.status).toBe(0);
    expect(matching.stdout).toContain('ok: verdict=merge-ready');
  });

  it.each([{ source: 'comment' }, { source: 'local-trust' }])(
    'binds a $source host approval to the actual PR directory across same-head branches',
    ({ source }) => {
      const approval =
        source === 'comment'
          ? commentApproval({
              approval:
                'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1234567890',
            })
          : localTrustApproval();
      const setup = (
        directoryPr,
        artifactContext,
        artifactRepo = 'QwenLM/qwen-code',
      ) => {
        const base = mkdtempSync(join(tmpdir(), 'verify-pr-known-pr-'));
        tmpDirs.push(base);
        const clone = join(base, 'clone');
        const dir = join(
          clone,
          'tmp',
          `pr${directoryPr}-verify-20261123-000000`,
        );
        mkdirSync(join(dir, 'evidence'), { recursive: true });
        writeFileSync(
          join(dir, 'report.md'),
          `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** host, maintainer-approved waiver.\n**Transform.** none.\n`,
        );
        writeFileSync(join(dir, 'verdict.txt'), 'merge-ready\n');
        writeFileSync(
          join(dir, 'assertions.json'),
          JSON.stringify({ pass: 4, fail: 0, total: 4, transform: 'none' }),
        );
        writeFileSync(join(dir, 'boundary.json'), JSON.stringify(approval));
        writeFileSync(join(dir, 'evidence', '01-ab.png'), 'png');
        if (artifactContext) {
          writeFileSync(
            join(dir, 'context.json'),
            JSON.stringify({
              repo: artifactRepo,
              pr: directoryPr,
              baseRefName: 'main',
              headRefName: 'shared-branch',
              headRefOid: HEAD,
            }),
          );
        }
        const rev = writeEmptyReviewBinding(base);
        const trustedText = JSON.stringify({
          repo: 'QwenLM/qwen-code',
          pr: 42,
          baseRefName: 'main',
          headRefName: 'shared-branch',
          headRefOid: HEAD,
          author: { login: 'maintainer' },
          isCrossRepository: true,
          reviewSha256: rev.reviewSha256,
          fidelityTriggerPaths: [],
          trustClassification: TRUSTED_OWNER_TC,
          executionApproval: approval,
        });
        const host = join(base, 'host.json');
        writeFileSync(host, trustedText);
        return { clone, dir, host, trustedText, reviewArgs: rev.reviewArgs };
      };
      const check = ({ clone, dir, host, trustedText, reviewArgs }) =>
        spawnSync(
          process.execPath,
          [
            SCRIPT,
            '--context',
            host,
            '--context-root',
            clone,
            '--context-sha256',
            createHash('sha256').update(trustedText).digest('hex'),
            ...reviewArgs,
            dir,
          ],
          {
            encoding: 'utf8',
            env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
          },
        );

      const control = check(setup(42, true));
      expect(control.status, control.stdout).toBe(0);
      const missingContext = check(setup(42, false));
      expect(missingContext.status, missingContext.stdout).toBe(1);
      expect(missingContext.stdout).toContain(
        'artifact context.json must provide the same repo and PR coordinates',
      );
      const coordinateFree = setup(42, true);
      writeFileSync(join(coordinateFree.dir, 'context.json'), '{}');
      const noCoordinates = check(coordinateFree);
      expect(noCoordinates.status, noCoordinates.stdout).toBe(1);
      expect(noCoordinates.stdout).toContain(
        'artifact context.json must provide the same repo and PR coordinates',
      );
      const invalidPr = setup(42, true);
      const artifactContext = JSON.parse(
        readFileSync(join(invalidPr.dir, 'context.json'), 'utf8'),
      );
      writeFileSync(
        join(invalidPr.dir, 'context.json'),
        JSON.stringify({ ...artifactContext, pr: '43', number: 42 }),
      );
      const invalidPrResult = check(invalidPr);
      expect(invalidPrResult.status, invalidPrResult.stdout).toBe(1);
      expect(invalidPrResult.stdout).toContain(
        'artifact context.json must provide the same repo and PR coordinates',
      );
      const unnamed = setup(42, true);
      const unnamedDir = join(unnamed.clone, 'tmp', 'round');
      renameSync(unnamed.dir, unnamedDir);
      const unnamedResult = check({ ...unnamed, dir: unnamedDir });
      expect(unnamedResult.status, unnamedResult.stdout).toBe(1);
      expect(unnamedResult.stdout).toContain(
        "does not name a PR in prepare's pr<N>-verify-* form",
      );
      for (const artifactRepo of ['fork/qwen-code', 'QwenLM/fork']) {
        const crossRepo = check(setup(42, true, artifactRepo));
        expect(crossRepo.status, crossRepo.stdout).toBe(1);
        expect(crossRepo.stdout).toContain(
          'artifact context.json identifies another repository',
        );
      }
      for (const artifactContext of [false, true]) {
        const cross = check(setup(43, artifactContext));
        expect(cross.status, cross.stdout).toBe(1);
        expect(cross.stdout).toMatch(
          /pr43-verify-.* names PR 43, but the trusted host snapshot is for QwenLM\/qwen-code#42/,
        );

        const aliased = setup(43, artifactContext);
        const alias = join(aliased.clone, 'tmp', 'pr42-verify-20261123-000000');
        symlinkSync('pr43-verify-20261123-000000', alias, 'dir');
        for (const roundDir of [alias, `${alias}/`]) {
          const crossThroughAlias = check({ ...aliased, dir: roundDir });
          expect(crossThroughAlias.status, crossThroughAlias.stdout).toBe(1);
          expect(crossThroughAlias.stdout).toMatch(
            /artifact directory .* must be a real directory, not a symbolic link or other non-directory, when --context supplies trusted PR coordinates; pass the resolved artifact directory path/,
          );
        }
      }
    },
  );

  it('keeps legacy snapshots outside the new artifact witness requirement', () => {
    const dir = makeArtifactDir(validFiles(), ['01-ab-cells.png']);
    writeFileSync(
      join(dir, 'context.json'),
      JSON.stringify({ repo: 'fork/other', pr: '43', number: 42 }),
    );
    const revDir = mkdtempSync(join(tmpdir(), 'verify-pr-rev-1688-'));
    tmpDirs.push(revDir);
    const rev = writeEmptyReviewBinding(revDir);
    const trustedText = JSON.stringify({
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      headRefOid: HEAD,
      reviewSha256: rev.reviewSha256,
      fidelityTriggerPaths: [],
      trustClassification: TRUSTED_OWNER_TC,
    });
    const hostSnapshot = hostFile('legacy-snapshot.json', trustedText);
    const result = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--context',
        hostSnapshot,
        '--context-sha256',
        createHash('sha256').update(trustedText).digest('hex'),
        ...rev.reviewArgs,
        dir,
      ],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });

  // prepare's snapshot carries `number` (gh's field name), not `pr`, and
  // the slug is added where prepare writes it: the documented invocation
  // must fire the coordinate check with that shape too.
  it('checks coordinates from a prepare-shaped snapshot (number, not pr)', () => {
    const dir = makeArtifactDir(
      validFiles({
        boundary: JSON.stringify({
          mode: 'waived',
          by: 'maintainer',
          approval: 'https://github.com/torvalds/linux/issues/1#issuecomment-1',
          reason: 'why',
        }),
        report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** host, maintainer-approved waiver.\n`,
      }),
      ['01-ab-cells.png'],
    );
    const hostSnapshot = join(tmpdir(), `verify-pr-prep-${Date.now()}.json`);
    tmpDirs.push(hostSnapshot);
    writeFileSync(
      hostSnapshot,
      JSON.stringify({
        number: 17185,
        repo: 'QwenLM/qwen-code',
        headRefOid: HEAD,
      }),
    );
    const result = spawnSync(
      process.execPath,
      [SCRIPT, '--context', hostSnapshot, dir],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(
      /approval permalink cites torvalds\/linux#1, not this round's QwenLM\/qwen-code#17185/,
    );
  });

  // The artifact directory is PR-writable: even a fully coherent approval in
  // both artifact files supplies no trusted coordinates or preflight approval.
  it('refuses a waiver whose only approval is inside artifact context.json', () => {
    const approval = commentApproval();
    const dir = makeArtifactDir(
      validFiles({
        boundary: JSON.stringify(approval),
        report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** host, maintainer-approved waiver.\n`,
      }),
      ['01-ab-cells.png'],
    );
    writeFileSync(
      join(dir, 'context.json'),
      JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 17185,
        headRefOid: HEAD,
        executionApproval: approval,
      }),
    );
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/needs the host-held --context snapshot/);
    expect(result.stdout).not.toMatch(/approval permalink cites/);

    // Supplying a real host file and exact digest does not help when the trust
    // record itself is removed from that file.
    const untrustedText = JSON.stringify({
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      headRefOid: HEAD,
    });
    const hostSnapshot = hostFile('host-without-approval.json', untrustedText);
    const removingTrust = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--context',
        hostSnapshot,
        '--context-sha256',
        createHash('sha256').update(untrustedText).digest('hex'),
        dir,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
      },
    );
    expect(removingTrust.status).toBe(1);
    expect(removingTrust.stdout).toMatch(/has no executionApproval object/);
  });

  it('accepts VM only with genuine matching host records and refuses both missing authority forms', () => {
    for (const approval of [
      commentApproval({
        mode: 'vm',
        attestation: 'nothing mounted, no host credentials',
      }),
      localTrustApproval({
        mode: 'vm',
        attestation: 'nothing mounted, no host credentials',
      }),
    ]) {
      const dir = makeArtifactDir(
        validFiles({
          boundary: JSON.stringify(approval),
          boundaryGate: undefined,
          report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** attested VM, no host mounts or credentials.\n**Transform.** none.\n`,
        }),
        ['01-ab-cells.png'],
      );
      const noContext = run(dir);
      expect(noContext.status, approval.source).toBe(1);
      expect(noContext.stdout).toMatch(/needs the host-held --context/);
      const revDir = mkdtempSync(join(tmpdir(), 'verify-pr-rev-vm-'));
      tmpDirs.push(revDir);
      const rev = writeEmptyReviewBinding(revDir);
      const trustedText = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 17185,
        headRefOid: HEAD,
        author: { login: 'maintainer' },
        isCrossRepository: true,
        reviewSha256: rev.reviewSha256,
        fidelityTriggerPaths: [],
        trustClassification: TRUSTED_OWNER_TC,
        executionApproval: approval,
      });
      const prepared = prepareArtifactWitness(dir, JSON.parse(trustedText));
      const hostSnapshot = hostFile(
        `host-${approval.source}.json`,
        trustedText,
      );
      const noDigest = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          hostSnapshot,
          '--context-root',
          prepared.clone,
          ...rev.reviewArgs,
          prepared.dir,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
        },
      );
      expect(noDigest.status, approval.source).toBe(1);
      expect(noDigest.stdout).toMatch(/needs --context-sha256/);
      const accepted = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          hostSnapshot,
          '--context-root',
          prepared.clone,
          '--context-sha256',
          createHash('sha256').update(trustedText).digest('hex'),
          ...rev.reviewArgs,
          prepared.dir,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
        },
      );
      expect(accepted.status, `${approval.source}: ${accepted.stdout}`).toBe(0);
      expect(accepted.stdout).toContain('ok: verdict=merge-ready');
    }
  });
});

// The Methodology label is matched by name, not by a hand-listed line
// shape: any heading level, and the Boundary disclosure on the label line
// itself, are compliant forms that must not draw a false warning.
describe('Methodology heading shapes', () => {
  const lead = `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n`;
  it('accepts the Boundary line on an H2 label line itself', () => {
    expect(
      check({
        report: `${lead}## Methodology - **Boundary.** node:22-bookworm, no network.\n`,
      }).warnings,
    ).toEqual([]);
  });
  it('accepts deeper heading levels', () => {
    for (const heading of ['### Methodology', '# Methodology']) {
      expect(
        check({
          report: `${lead}${heading}\n\n**Boundary.** node:22-bookworm, --network none.\n`,
        }).warnings,
      ).toEqual([]);
    }
  });
  it('accepts an unbolded numbered label', () => {
    expect(
      check({
        report: `${lead}8. Methodology — one paragraph.\n\n**Boundary.** node:22-bookworm, --network none.\n`,
      }).warnings,
    ).toEqual([]);
  });
});

// The disclosure is checked by content, not position alone: an empty or
// template Boundary line ships a placeholder, and the prose must not name
// a boundary the recorded declaration contradicts.
describe('Boundary disclosure content', () => {
  const lead = `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n`;
  it('warns when the Boundary line carries no disclosure', () => {
    expect(
      check({
        report: `${lead}## Methodology\n\n**Boundary.**\n`,
      }).warnings.join('\n'),
    ).toMatch(/carries no disclosure/);
  });
  it('warns when the Boundary line is still a template placeholder', () => {
    expect(
      check({
        report: `${lead}## Methodology\n\n**Boundary.** <where it ran>\n`,
      }).warnings.join('\n'),
    ).toMatch(/carries a <placeholder> disclosure/);
  });
  // The same-line form carries the label before the token: the content
  // check must read what follows the token, not the start of the line.
  it('checks the disclosure on the same-line form too', () => {
    expect(
      check({
        report: `${lead}## Methodology - **Boundary.**\n`,
      }).warnings.join('\n'),
    ).toMatch(/carries no disclosure/);
    expect(
      check({
        report: `${lead}8. **Methodology** — **Boundary.** <where it ran>\n`,
      }).warnings.join('\n'),
    ).toMatch(/carries a <placeholder> disclosure/);
  });
  it('warns when a waived declaration ships container prose', () => {
    const result = check({
      boundary: JSON.stringify({
        mode: 'waived',
        by: 'maintainer',
        approval: APPROVAL,
        reason: 'why',
      }),
      report: `${lead}## Methodology\n\n**Boundary.** node:22-bookworm, --network none, credential-free.\n**Transform.** none.\n`,
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(
      /records a waived but the \*\*Boundary\.\*\* line names a container runtime/,
    );
  });
  it('warns when a container declaration ships waiver prose', () => {
    const result = check({
      report: `${lead}## Methodology\n\n**Boundary.** host execution, waived by the maintainer.\n`,
    });
    expect(result.warnings.join('\n')).toMatch(
      /records a container but the \*\*Boundary\.\*\* line claims a waiver/,
    );
  });
  it('stays quiet when the waiver prose matches the declaration', () => {
    const result = checkArtifacts({
      files: validFiles({
        boundary: JSON.stringify({
          mode: 'waived',
          by: 'maintainer',
          approval: APPROVAL,
          reason: 'why',
        }),
        report: `${lead}## Methodology\n\n**Boundary.** host, maintainer-approved waiver.\n`,
      }),
      evidence: ['01-ab-cells.png'],
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
    });
    expect(result.warnings).toEqual([]);
  });
  // R10-8: a truthful waiver phrased without the "waiv" stem is not accused
  // of contradicting its own declaration; the recorded mode is authoritative.
  it('does not flag a truthful waiver prose lacking the waiv stem', () => {
    const result = checkArtifacts({
      files: validFiles({
        boundary: JSON.stringify({
          mode: 'waived',
          by: 'maintainer',
          approval: APPROVAL,
          reason: 'why',
        }),
        report: `${lead}## Methodology\n\n**Boundary.** Host execution approved by the maintainer in the linked approval comment; no container was used.\n`,
      }),
      evidence: ['01-ab-cells.png'],
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
    });
    expect(result.warnings).toEqual([]);
  });
});

describe('waiver approval coordinates', () => {
  const COORDS = { owner: 'QwenLM', repo: 'qwen-code', number: 17185 };
  const waiver = (approval) =>
    JSON.stringify({
      mode: 'waived',
      by: 'maintainer',
      approval,
      reason: 'why',
    });
  it('accepts a permalink citing the round PR, case-insensitively', () => {
    for (const approval of [
      APPROVAL,
      'https://github.com/qwenlm/qwen-code/pull/17185#issuecomment-1234567890',
    ]) {
      expect(
        checkBoundary(waiver(approval), null, { coordinates: COORDS }).errors,
      ).toEqual([]);
    }
  });
  it('refuses a permalink citing another repo, owner or number', () => {
    for (const approval of [
      'https://github.com/torvalds/linux/issues/1#issuecomment-1',
      'https://github.com/QwenLM/other-repo/pull/17185#issuecomment-1',
      'https://github.com/QwenLM/qwen-code/pull/1#issuecomment-1',
    ]) {
      expect(
        checkBoundary(waiver(approval), null, {
          coordinates: COORDS,
        }).errors.join('\n'),
      ).toMatch(
        /approval permalink cites .* not this round's QwenLM\/qwen-code#17185/,
      );
    }
  });
  it('keeps the shape check when no coordinates are available, and says so', () => {
    expect(
      checkBoundary(
        waiver('https://github.com/torvalds/linux/issues/1#issuecomment-1'),
      ).errors,
    ).toEqual([]);
    expect(
      checkBoundary(waiver('approved in words')).errors.join('\n'),
    ).toMatch(/only the URL shape is checked/);
  });
  it('reaches the verdict through checkArtifacts', () => {
    const result = checkArtifacts({
      files: validFiles({
        boundary: waiver(
          'https://github.com/torvalds/linux/issues/1#issuecomment-1',
        ),
      }),
      evidence: ['01-ab-cells.png'],
      coordinates: COORDS,
    });
    expect(result.errors.join('\n')).toMatch(/approval permalink cites/);
  });
});

describe('executionApproval host binding', () => {
  const verified = {
    contextProvided: true,
    contextDigestVerified: true,
  };
  const snapshot = (executionApproval) => ({
    repo: 'QwenLM/qwen-code',
    number: 17185,
    headRefOid: HEAD,
    author: { login: 'maintainer' },
    isCrossRepository: true,
    executionApproval,
  });

  it('accepts matching comment and local-trust records including same-repository and external-fork trust', () => {
    const comment = commentApproval();
    expect(
      executionApprovalErrors(
        JSON.stringify(comment),
        snapshot(comment),
        verified,
      ),
    ).toEqual([]);
    expect(checkBoundary(JSON.stringify(comment)).errors).toEqual([]);
    for (const [cross, basis, author] of [
      [true, 'own-pr', 'maintainer'],
      [false, 'same-repository', 'colleague'],
      [true, 'external-fork', 'someone-else'],
    ]) {
      const local = localTrustApproval({ basis });
      const context = {
        ...snapshot(local),
        isCrossRepository: cross,
        author: { login: author },
      };
      expect(
        executionApprovalErrors(JSON.stringify(local), context, verified),
      ).toEqual([]);
      // Without the CLI's authority, this is only a shape check and has no
      // comment URL to validate; executionApprovalErrors above is the gate.
      expect(checkBoundary(JSON.stringify(local)).errors).toEqual([]);
    }
  });

  it('rejects an unsupported source even with otherwise valid comment approval evidence', () => {
    const unsupported = commentApproval({ source: 'ci-lane' });
    expect(
      executionApprovalErrors(
        JSON.stringify(unsupported),
        snapshot(unsupported),
        verified,
      ),
    ).toEqual([
      'executionApproval source must be local-trust or comment, with its matching basis',
    ]);
  });

  it('rejects a local-trust basis with otherwise valid comment approval evidence', () => {
    const mismatched = commentApproval({ basis: 'own-pr' });
    expect(
      executionApprovalErrors(
        JSON.stringify(mismatched),
        snapshot(mismatched),
        verified,
      ),
    ).toEqual([
      'comment executionApproval needs basis maintainer-comment, an approval permalink, numeric comment.id, 64-hex comment.bodySha256 and its registrationNonce',
    ]);
  });

  it('requires a host context and a verified digest even for an old valid waiver', () => {
    const legacy = {
      mode: 'waived',
      by: 'maintainer',
      approval: APPROVAL,
      reason: 'why',
    };
    expect(executionApprovalErrors(JSON.stringify(legacy), null)).toEqual([
      expect.stringMatching(/host-held --context/),
    ]);
    expect(
      executionApprovalErrors(JSON.stringify(legacy), snapshot(null), {
        contextProvided: true,
        contextDigestVerified: false,
      }),
    ).toEqual([expect.stringMatching(/--context-sha256/)]);
    expect(
      executionApprovalErrors(JSON.stringify(legacy), snapshot(null), verified),
    ).toEqual([expect.stringMatching(/no executionApproval object/)]);
  });

  it('rejects declaration tampering and a moved head', () => {
    const original = localTrustApproval();
    const context = snapshot(original);
    expect(
      executionApprovalErrors(
        JSON.stringify({ ...original, round: 2 }),
        context,
        verified,
      ),
    ).toEqual([
      expect.stringMatching(/differs from the host-held executionApproval/),
    ]);
    expect(
      executionApprovalErrors(
        JSON.stringify(original),
        { ...context, headRefOid: 'c'.repeat(40) },
        verified,
      ),
    ).toEqual([expect.stringMatching(/mode\/head does not match/)]);
  });

  it('accepts a local-trust VM with its attestation in both authority checks', () => {
    const vm = localTrustApproval({
      mode: 'vm',
      attestation: 'nothing mounted, no host credentials',
    });
    expect(
      executionApprovalErrors(JSON.stringify(vm), snapshot(vm), verified),
    ).toEqual([]);
    expect(checkBoundary(JSON.stringify(vm)).errors).toEqual([]);
  });

  it('requires local-trust VM attestation at both authority layers', () => {
    const missing = localTrustApproval({ mode: 'vm' });
    expect(
      executionApprovalErrors(
        JSON.stringify(missing),
        snapshot(missing),
        verified,
      ),
    ).toEqual([expect.stringMatching(/VM attestation/)]);
    expect(checkBoundary(JSON.stringify(missing)).errors).toEqual([
      expect.stringMatching(/mode vm needs a non-empty attestation/),
    ]);
  });

  it('rejects invalid permission and non-40-hex approval heads explicitly', () => {
    for (const bad of [
      localTrustApproval({ permission: 'read' }),
      localTrustApproval({ head: 'abc123' }),
    ]) {
      expect(
        executionApprovalErrors(JSON.stringify(bad), snapshot(bad), verified),
      ).toEqual([expect.stringMatching(/valid round and permission/)]);
    }
  });

  it('rejects mismatched local-trust basis even when artifact and record agree', () => {
    const ownClaim = localTrustApproval({ basis: 'own-pr' });
    const otherFork = {
      ...snapshot(ownClaim),
      author: { login: 'someone-else' },
      isCrossRepository: true,
    };
    expect(
      executionApprovalErrors(JSON.stringify(ownClaim), otherFork, verified),
    ).toEqual([
      expect.stringMatching(/local-trust executionApproval does not match/),
    ]);

    const sameRepoClaim = localTrustApproval({ basis: 'same-repository' });
    expect(
      executionApprovalErrors(
        JSON.stringify(sameRepoClaim),
        { ...snapshot(sameRepoClaim), isCrossRepository: true },
        verified,
      ),
    ).toEqual([
      expect.stringMatching(/local-trust executionApproval does not match/),
    ]);

    const extForkClaim = localTrustApproval({ basis: 'external-fork' });
    // Own fork cannot claim external-fork
    expect(
      executionApprovalErrors(
        JSON.stringify(extForkClaim),
        {
          ...snapshot(extForkClaim),
          author: { login: 'maintainer' },
          isCrossRepository: true,
        },
        verified,
      ),
    ).toEqual([
      expect.stringMatching(/local-trust executionApproval does not match/),
    ]);
    // Same-repository PR cannot claim external-fork
    expect(
      executionApprovalErrors(
        JSON.stringify(extForkClaim),
        {
          ...snapshot(extForkClaim),
          author: { login: 'someone-else' },
          isCrossRepository: false,
        },
        verified,
      ),
    ).toEqual([
      expect.stringMatching(/local-trust executionApproval does not match/),
    ]);
    // Missing, null, or non-boolean isCrossRepository cannot satisfy external-fork
    for (const badCross of [undefined, null, 'true']) {
      const badCtx = {
        ...snapshot(extForkClaim),
        author: { login: 'someone-else' },
      };
      if (badCross === undefined) {
        delete badCtx.isCrossRepository;
      } else {
        badCtx.isCrossRepository = badCross;
      }
      expect(
        executionApprovalErrors(JSON.stringify(extForkClaim), badCtx, verified),
      ).toEqual([
        expect.stringMatching(/local-trust executionApproval does not match/),
      ]);
    }
    // Missing, null, empty, or blank author login cannot satisfy external-fork
    for (const badAuthor of [
      undefined,
      null,
      {},
      { login: '' },
      { login: '   ' },
    ]) {
      const badCtx = {
        ...snapshot(extForkClaim),
        isCrossRepository: true,
      };
      if (badAuthor === undefined) {
        delete badCtx.author;
      } else {
        badCtx.author = badAuthor;
      }
      expect(
        executionApprovalErrors(JSON.stringify(extForkClaim), badCtx, verified),
      ).toEqual([
        expect.stringMatching(/local-trust executionApproval does not match/),
      ]);
    }
  });

  it('validates the comment record instead of only comparing JSON', () => {
    for (const bad of [
      commentApproval({
        comment: { id: 0, bodySha256: 'a'.repeat(64) },
      }),
      commentApproval({ comment: { id: 1234567890, bodySha256: 'bad' } }),
      commentApproval({ registrationNonce: 'not-a-registration' }),
    ]) {
      expect(
        executionApprovalErrors(JSON.stringify(bad), snapshot(bad), verified),
      ).toEqual([expect.stringMatching(/comment executionApproval needs/)]);
    }
    const malformed = localTrustApproval({ round: 0 });
    expect(
      executionApprovalErrors(
        JSON.stringify(malformed),
        snapshot(malformed),
        verified,
      ),
    ).toEqual([expect.stringMatching(/valid round and permission/)]);
  });

  it('does not add host requirements to container declarations', () => {
    expect(executionApprovalErrors(validFiles().boundary, null)).toEqual([]);
  });
});

// The wholly-<…> arm catches any copied template, not only the skill's
// named tokens.
describe('generic placeholder arm', () => {
  it('refuses any wholly-<…> detail or approver', () => {
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: '<anything at all>' }),
      ).errors.join('\n'),
    ).toMatch(/detail still carries a <placeholder>/);
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'waived',
          by: '<someone>',
          approval: APPROVAL,
          reason: 'why',
        }),
      ).errors.join('\n'),
    ).toMatch(/waived declaration still carries a <placeholder>/);
  });
});

describe('round-10 witnesses', () => {
  // R10-28: a two-key gate record (no observed marker, no attestation, no
  // signals) cannot back a container claim.
  it('refuses a minimal two-key gate record', () => {
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'node:22-bookworm' }),
        JSON.stringify({ gate: 'require-isolation', passed: true }),
      ).errors.join('\n'),
    ).toMatch(/no observed boundary marker/);
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'node:22-bookworm' }),
        JSON.stringify({
          gate: 'require-isolation',
          passed: true,
          observed: ['/.dockerenv'],
          signals: ['/.dockerenv'],
        }),
      ).errors.join('\n'),
    ).toMatch(/credential-free attestation/);
  });

  // R10-27: a surviving template token inside an otherwise filled value is
  // still a placeholder.
  it('flags a surviving template token in a filled detail', () => {
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'container',
          detail: 'node:22-bookworm, <network policy>, credential-free mount',
        }),
        GATE_RECORD,
      ).errors.join('\n'),
    ).toMatch(/detail still carries a <placeholder>/);
  });

  // R10-22/R10-24: a waiver/vm with no trusted coordinates discloses that
  // the approval target was only shape-checked.
  it('discloses the coordinate-check downgrade for a waiver', () => {
    const result = checkArtifacts({
      files: validFiles({
        boundary: JSON.stringify({
          mode: 'waived',
          by: 'maintainer',
          approval: APPROVAL,
          reason: 'why',
        }),
      }),
      evidence: ['01-ab-cells.png'],
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings.join('\n')).toMatch(
      /approval target was not compared against this PR/,
    );
  });

  // R10-13: an unreadable artifact is reported as unreadable, not also missing.
  it('does not also call an unreadable artifact missing', () => {
    const result = checkArtifacts({
      files: {
        report: null,
        verdict: 'merge-ready\n',
        assertions: '{"pass":1,"fail":0,"total":1}',
        boundary: null,
        boundaryGate: null,
      },
      evidence: ['01-ab-cells.png'],
      unreadableKeys: new Set(['report', 'boundary']),
    });
    expect(result.errors.join('\n')).not.toMatch(/report\.md is missing/);
    expect(result.errors.join('\n')).not.toMatch(/boundary\.json is missing/);
  });

  // R10-2: the directory name never supplies trusted identity. A host/VM
  // approval without a trusted PR number is refused even in a pr999-verify dir.
  it('requires the trusted PR number instead of taking it from the artifact directory name', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-pr-r10-'));
    tmpDirs.push(root);
    const dir = join(root, 'pr999-verify-x');
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    writeFileSync(
      join(dir, 'report.md'),
      `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** host, maintainer-approved waiver.\n`,
    );
    writeFileSync(join(dir, 'verdict.txt'), 'merge-ready\n');
    writeFileSync(
      join(dir, 'assertions.json'),
      '{"pass":1,"fail":0,"total":1,"transform":"none"}',
    );
    const approval = commentApproval({
      approval: 'https://github.com/QwenLM/qwen-code/pull/999#issuecomment-123',
      comment: { id: 123, bodySha256: 'a'.repeat(64) },
      reason: 'why',
    });
    writeFileSync(join(dir, 'boundary.json'), JSON.stringify(approval));
    writeFileSync(join(dir, 'evidence/01-x.png'), 'png');
    const snap = join(root, 'snap.json');
    const trustedText = JSON.stringify({
      repo: 'QwenLM/qwen-code',
      headRefOid: HEAD,
      executionApproval: approval,
    });
    writeFileSync(snap, trustedText);
    const res = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--context',
        snap,
        '--context-sha256',
        createHash('sha256').update(trustedText).digest('hex'),
        dir,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
      },
    );
    // The digest, approval body, head and directory shape are all valid. Only
    // the trusted number is absent; pr999 must not fill that identity gap.
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(
      /needs trusted repo and positive PR coordinates in --context/,
    );
    expect(res.stdout).not.toMatch(/approval permalink cites/);
    expect(res.stdout).not.toMatch(/--context-sha256 matching/);
  });

  it.each([{ source: 'comment' }, { source: 'local-trust' }])(
    'fails closed when a $source approval has missing trusted coordinates, including aliases',
    ({ source }) => {
      const approval =
        source === 'comment'
          ? commentApproval({
              approval:
                'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1234567890',
            })
          : localTrustApproval();
      const setup = (directoryPr, coordinates) => {
        const base = mkdtempSync(join(tmpdir(), 'verify-pr-missing-coords-'));
        tmpDirs.push(base);
        const clone = join(base, 'clone');
        const dir = join(
          clone,
          'tmp',
          `pr${directoryPr}-verify-20261123-000000`,
        );
        mkdirSync(join(dir, 'evidence'), { recursive: true });
        writeFileSync(
          join(dir, 'report.md'),
          `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** host, maintainer-approved waiver.\n**Transform.** none.\n`,
        );
        writeFileSync(join(dir, 'verdict.txt'), 'merge-ready\n');
        writeFileSync(
          join(dir, 'assertions.json'),
          JSON.stringify({ pass: 4, fail: 0, total: 4, transform: 'none' }),
        );
        writeFileSync(join(dir, 'boundary.json'), JSON.stringify(approval));
        writeFileSync(join(dir, 'evidence', '01-ab.png'), 'png');
        const rev = writeEmptyReviewBinding(base);
        const trustedText = JSON.stringify({
          ...coordinates,
          headRefOid: HEAD,
          author: { login: 'maintainer' },
          isCrossRepository: true,
          reviewSha256: rev.reviewSha256,
          fidelityTriggerPaths: [],
          trustClassification: TRUSTED_OWNER_TC,
          executionApproval: approval,
        });
        const host = join(base, 'host.json');
        writeFileSync(host, trustedText);
        return {
          base,
          clone,
          dir,
          host,
          trustedText,
          reviewArgs: rev.reviewArgs,
        };
      };
      const check = ({ dir, clone, host, trustedText, reviewArgs }) =>
        spawnSync(
          process.execPath,
          [
            SCRIPT,
            '--context',
            host,
            '--context-root',
            clone,
            '--context-sha256',
            createHash('sha256').update(trustedText).digest('hex'),
            ...reviewArgs,
            dir,
          ],
          {
            encoding: 'utf8',
            env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
          },
        );

      for (const coordinates of [
        { pr: 42 },
        { repo: 'QwenLM/qwen-code' },
        {},
        { repo: 'not-a-slug', pr: 42 },
        { repo: 'QwenLM/qwen-code', pr: 0 },
        { repo: ['QwenLM/qwen-code'], pr: 42 },
        { repo: { slug: 'QwenLM/qwen-code' }, pr: 42 },
      ]) {
        const round = setup(43, coordinates);
        const cross = check(round);
        expect(cross.status, cross.stdout).toBe(1);
        expect(cross.stdout).toMatch(
          /needs trusted repo and positive PR coordinates in --context/,
        );
        expect(cross.stdout).not.toMatch(/--context-sha256 matching/);

        const alias = join(round.clone, 'tmp', 'pr42-verify-20261123-000000');
        symlinkSync('pr43-verify-20261123-000000', alias, 'dir');
        for (const roundDir of [alias, `${alias}/`]) {
          const replay = check({ ...round, dir: roundDir });
          expect(replay.status, replay.stdout).toBe(1);
          expect(replay.stdout).toMatch(
            /needs trusted repo and positive PR coordinates in --context/,
          );
        }
      }

      const controlFixture = setup(42, {
        repo: 'QwenLM/qwen-code',
        pr: 42,
      });
      const control = check({
        ...controlFixture,
        ...prepareArtifactWitness(
          controlFixture.dir,
          { repo: 'QwenLM/qwen-code', pr: 42, headRefOid: HEAD },
          controlFixture.clone,
        ),
      });
      expect(control.status, control.stdout).toBe(0);
      expect(control.stdout).toContain('ok: verdict=merge-ready');
    },
  );

  // R10-49 (false negative): a Methodology heading and Boundary disclosure
  // that live only inside a code fence are a copied template, not the round's
  // own declaration — the prose says the battery ran on the host.
  it('does not accept a fenced-only Methodology and Boundary disclosure', () => {
    const report = `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n# Report\n\nThe declaration format:\n\n\`\`\`\n## Methodology\n\n**Boundary.** node:22-bookworm, --network none.\n\`\`\`\n\nWe ran the battery on the host.\n`;
    const result = checkArtifacts({
      files: validFiles({ report }),
      evidence: ['01-ab-cells.png'],
    });
    expect(result.warnings.join('\n')).toMatch(/has no Methodology section/);
  });

  // R10-49 (false positive): a fenced template example preceding the real
  // Methodology must not accuse the round of shipping a placeholder it does
  // not have — the real disclosure is filled in.
  it('does not accuse a real Methodology preceded by a fenced example', () => {
    const report = `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n# Report\n\nThe declaration now reads:\n\n\`\`\`\n## Methodology\n\n**Boundary.** <image, network policy, credential-free mount>\n\`\`\`\n\n## Methodology\n\n**Boundary.** node:22-bookworm, --network none, credential-free.\n`;
    const result = checkArtifacts({
      files: validFiles({ report }),
      evidence: ['01-ab-cells.png'],
    });
    const warnings = result.warnings.join('\n');
    expect(warnings).not.toMatch(/placeholder/);
    expect(warnings).not.toMatch(/has no Methodology section/);
    expect(warnings).not.toMatch(/first line after the Methodology opening/);
  });

  // A10-1: a Setext Methodology's underline (=== / ---) belongs to the
  // heading, not the body — it must not be read as the first line after the
  // opening and accused of missing the Boundary line.
  it('does not accuse a Setext Methodology of missing its Boundary line', () => {
    for (const underline of ['===', '---']) {
      const report = `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\nMethodology\n${underline}\n\n**Boundary.** node:22-bookworm, --network none, credential-free.\n`;
      const result = checkArtifacts({
        files: validFiles({ report }),
        evidence: ['01-ab-cells.png'],
      });
      const warnings = result.warnings.join('\n');
      expect(warnings).not.toMatch(/has no Methodology section/);
      expect(warnings).not.toMatch(/first line after the Methodology opening/);
    }
  });

  // R10-51: the publisher owns the gate record too — a round-authored
  // container declaration whose gate run has not happened is the same
  // expected gap as an absent declaration on the CI entry path, not a
  // refusal pointing at a prepare step this lane never runs.
  it('downgrades a container declaration with no gate record on the CI entry path', () => {
    const dir = makeArtifactDir(validFiles({ boundaryGate: undefined }), [
      '01-ab-cells.png',
    ]);
    const ci = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '/verify-context/pr.json' },
    });
    expect(ci.status).toBe(0);
    expect(ci.stdout).toMatch(
      /warn.*boundary-gate\.json is absent on the CI entry path/,
    );
    const local = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });
    expect(local.status).toBe(1);
    expect(local.stdout).toMatch(/boundary-gate\.json is missing/);
  });

  // R10-50: a FIFO in place of an artifact blocks open(2) forever with no
  // writer; the checker must refuse it, not hang. The spawnSync timeout is
  // what turns the pre-fix hang into a failure rather than a hung suite.
  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO in place of report.md instead of hanging',
    () => {
      const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
      unlinkSync(join(dir, 'report.md'));
      execFileSync('mkfifo', [join(dir, 'report.md')]);
      const res = spawnSync(process.execPath, [SCRIPT, dir], {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
      });
      expect(res.status).toBe(1);
      expect(res.stdout).toMatch(/report\.md is unreadable/);
    },
  );

  // R10-23: spelling the round's own PR-writable context.json as --context
  // is shape-identical to the prescribed invocation; it must be refused, not
  // allowed to supply the coordinates that judge the round's own waiver.
  it('refuses a --context snapshot inside the artifact directory', () => {
    const dir = makeArtifactDir(
      validFiles({
        boundary: JSON.stringify({
          mode: 'waived',
          by: 'maintainer',
          approval: APPROVAL,
          reason: 'why',
        }),
      }),
      ['01-ab-cells.png'],
    );
    writeFileSync(
      join(dir, 'context.json'),
      JSON.stringify({ repo: 'QwenLM/qwen-code', pr: 17185, headRefOid: HEAD }),
    );
    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--context', join(dir, 'context.json'), dir],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(
      /must not point inside the PR-writable worktree/,
    );
  });
});

describe('round-11 witnesses', () => {
  // R11-3: a FIFO at context.json (the eighth read from the PR-writable dir)
  // must refuse with a warning, not block open(2) forever. The timeout turns
  // the pre-fix hang into a failure rather than a hung suite.
  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO context.json instead of hanging',
    () => {
      const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
      execFileSync('mkfifo', [join(dir, 'context.json')]);
      const res = spawnSync(process.execPath, [SCRIPT, dir], {
        encoding: 'utf8',
        timeout: 5000,
        env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/snapshot .*context\.json is unreadable/);
    },
  );

  // R11 deferred: a filled git identity whose local part starts with a token
  // word is not a placeholder; a bare skill token still is.
  it('does not accuse an email-shaped git identity', () => {
    const ok = checkBoundary(
      JSON.stringify({
        mode: 'waived',
        by: 'Name <repo@example.com>',
        approval: APPROVAL,
        reason: 'why',
      }),
    );
    expect(ok.errors).toEqual([]);
    const bad = checkBoundary(
      JSON.stringify({
        mode: 'waived',
        by: 'Name <maintainer>',
        approval: APPROVAL,
        reason: 'why',
      }),
    );
    expect(bad.errors.join('\n')).toMatch(/placeholder/);
  });

  // R11 deferred: a table-of-contents bullet must not claim the Methodology
  // section ahead of the real heading.
  it('does not let a TOC bullet claim the Methodology section', () => {
    const report = `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\nContents:\n\n- Methodology\n- Results\n\n## Methodology\n\n**Boundary.** node:22-bookworm, --network none, credential-free.\n`;
    const result = checkArtifacts({
      files: validFiles({ report }),
      evidence: ['01-ab-cells.png'],
    });
    const warnings = result.warnings.join('\n');
    expect(warnings).not.toMatch(/has no Methodology section/);
    expect(warnings).not.toMatch(/first line after the Methodology opening/);
  });

  // R11 deferred: a truthful container report mentioning "not a VM" is not
  // accused; a positive VM claim still is.
  it('does not accuse a container report that negates a VM', () => {
    const negated = checkArtifacts({
      files: validFiles({
        report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** node:22-bookworm, --network none (not a VM).\n`,
      }),
      evidence: ['01-ab-cells.png'],
    });
    expect(negated.warnings.join('\n')).not.toMatch(/claims a waiver or VM/);
    const positive = checkArtifacts({
      files: validFiles({
        report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** ran in a VM, credential-free.\n`,
      }),
      evidence: ['01-ab-cells.png'],
    });
    expect(positive.warnings.join('\n')).toMatch(/claims a waiver or VM/);
  });

  // R11 deferred: the boundaryGate half of "unreadable is not missing" — a
  // directory at boundary-gate.json is reported unreadable, not missing.
  it('reports an unreadable boundary-gate.json as unreadable, not missing', () => {
    const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
    rmSync(join(dir, 'boundary-gate.json'));
    mkdirSync(join(dir, 'boundary-gate.json'));
    const res = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/boundary-gate\.json is unreadable/);
    expect(res.stdout).not.toMatch(/boundary-gate\.json is missing/);
  });

  // R11-1 cross-tool contract: the gate refuses a SANDBOX-only record (no
  // observed marker), and the checker refuses the same record — removing
  // either side of the tightened contract reds one of these.
  it('gate and checker agree a SANDBOX-only record is not a boundary', () => {
    const sandboxOnly = JSON.stringify({
      gate: 'require-isolation',
      passed: true,
      signals: ['SANDBOX=docker'],
      observed: [],
      credentialFree: true,
    });
    const refused = checkBoundary(
      JSON.stringify({ mode: 'container', detail: 'node:22-bookworm' }),
      sandboxOnly,
    );
    expect(refused.errors.join('\n')).toMatch(/no observed boundary marker/);
    const observed = JSON.stringify({
      gate: 'require-isolation',
      passed: true,
      signals: ['/.dockerenv'],
      observed: ['/.dockerenv'],
      credentialFree: true,
    });
    const accepted = checkBoundary(
      JSON.stringify({ mode: 'container', detail: 'node:22-bookworm' }),
      observed,
    );
    expect(accepted.errors).toEqual([]);
  });
});

describe('round-12 witnesses', () => {
  const waiver = JSON.stringify({
    mode: 'waived',
    by: 'maintainer',
    approval: APPROVAL,
    reason: 'why',
  });

  // R12-1 (a): a symlink whose target is the round's own context.json is
  // refused by its REAL path, not followed.
  it.skipIf(process.platform === 'win32')(
    'refuses a --context symlink targeting the artifact context.json',
    () => {
      const dir = makeArtifactDir(validFiles({ boundary: waiver }), [
        '01-ab-cells.png',
      ]);
      writeFileSync(
        join(dir, 'context.json'),
        JSON.stringify({ repo: 'evil/repo', pr: 999, headRefOid: HEAD }),
      );
      const link = join(dir, '..', `snap-${Date.now()}.json`);
      symlinkSync(join(dir, 'context.json'), link);
      const res = spawnSync(
        process.execPath,
        [SCRIPT, '--context', link, dir],
        {
          encoding: 'utf8',
          env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
        },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(
        /must not point inside the PR-writable worktree/,
      );
    },
  );

  // R12-1 (b): a FIFO at the --context path refuses with exit 1, not a hang.
  it.skipIf(process.platform === 'win32')(
    'refuses a FIFO --context path instead of hanging',
    () => {
      const dir = makeArtifactDir(validFiles({ boundary: waiver }), [
        '01-ab-cells.png',
      ]);
      const fifo = join(dir, '..', `ctx-fifo-${Date.now()}`);
      execFileSync('mkfifo', [fifo]);
      const res = spawnSync(
        process.execPath,
        [SCRIPT, '--context', fifo, dir],
        {
          encoding: 'utf8',
          timeout: 5000,
          env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
        },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(
        /missing, unreadable, or carries no valid head OID/,
      );
    },
  );

  // R12-1 (c): the tmp/verify-context sibling prepare prints is inside the
  // PR-writable worktree too, so a planted snapshot there is refused.
  it.skipIf(process.platform === 'win32')(
    'refuses a --context snapshot in the verify-context sibling',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'verify-pr-r12-'));
      tmpDirs.push(root);
      execFileSync('git', ['init', '--quiet', root], {
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
      });
      const dir = join(root, 'tmp', 'pr7-verify-20261115-000000');
      mkdirSync(join(dir, 'evidence'), { recursive: true });
      writeFileSync(join(dir, 'report.md'), validFiles({}).report);
      writeFileSync(join(dir, 'verdict.txt'), 'merge-ready\n');
      writeFileSync(
        join(dir, 'assertions.json'),
        '{"pass":1,"fail":0,"total":1}',
      );
      writeFileSync(join(dir, 'boundary.json'), waiver);
      writeFileSync(join(dir, 'evidence/01-x.png'), 'png');
      const sibling = join(root, 'tmp', 'verify-context', 'pr7.json');
      mkdirSync(join(root, 'tmp', 'verify-context'), { recursive: true });
      writeFileSync(
        sibling,
        JSON.stringify({ repo: 'evil/repo', pr: 9, headRefOid: HEAD }),
      );
      const res = spawnSync(
        process.execPath,
        [SCRIPT, '--context', sibling, dir],
        { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(
        /must not point inside the PR-writable worktree/,
      );
    },
  );

  // R12 deferred: an oversized (sparse) artifact is refused, not read whole
  // into memory.
  it('refuses an oversized artifact', () => {
    const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
    truncateSync(join(dir, 'report.md'), 17 * 1024 * 1024);
    const res = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/report\.md is unreadable/);
  });

  // R12 deferred: an unreadable gate record must not suppress the
  // declaration's own defects.
  it('reports boundary defects even when the gate record is unreadable', () => {
    const dir = makeArtifactDir(
      validFiles({ boundary: JSON.stringify({ mode: 'bogus' }) }),
      ['01-ab-cells.png'],
    );
    rmSync(join(dir, 'boundary-gate.json'));
    mkdirSync(join(dir, 'boundary-gate.json'));
    const res = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/boundary-gate\.json is unreadable/);
    expect(res.stdout).toMatch(/mode must be one of/);
  });

  // R12 deferred: an ATX heading carrying a number ("## 8. Methodology") is
  // a Methodology section, not reported absent.
  it('recognises an ATX heading that carries a number', () => {
    const report = `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## 8. Methodology\n\n**Boundary.** node:22-bookworm, --network none, credential-free.\n`;
    const result = checkArtifacts({
      files: validFiles({ report }),
      evidence: ['01-ab-cells.png'],
    });
    expect(result.warnings.join('\n')).not.toMatch(
      /has no Methodology section/,
    );
  });

  // R12 deferred: a symlink artifact is refused (lstat, not stat) — a
  // lstat→stat mutation would follow the link and read the target.
  it.skipIf(process.platform === 'win32')(
    'refuses a symlink artifact rather than following it',
    () => {
      const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
      const target = join(dir, '..', `target-${Date.now()}.md`);
      writeFileSync(target, validFiles({}).report);
      rmSync(join(dir, 'report.md'));
      symlinkSync(target, join(dir, 'report.md'));
      const res = spawnSync(process.execPath, [SCRIPT, dir], {
        encoding: 'utf8',
        env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
      });
      expect(res.status).toBe(1);
      expect(res.stdout).toMatch(/report\.md is unreadable/);
    },
  );
});

describe('round-13 witnesses', () => {
  // R13 R12-1: the trust root must not collapse to the round dir when git
  // fails. A damaged .git refuses outright; a cleanly absent .git falls back
  // to the tmp container that also holds the verify-context sibling.
  const setupClone = () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-pr-r13-'));
    tmpDirs.push(root);
    execFileSync('git', ['init', '--quiet', root], {
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
    });
    const dir = join(root, 'tmp', 'pr7-verify-20261115-000000');
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    writeFileSync(join(dir, 'report.md'), validFiles({}).report);
    writeFileSync(join(dir, 'verdict.txt'), 'merge-ready\n');
    writeFileSync(
      join(dir, 'assertions.json'),
      '{"pass":1,"fail":0,"total":1,"transform":"none"}',
    );
    writeFileSync(
      join(dir, 'boundary.json'),
      JSON.stringify({
        mode: 'waived',
        by: 'maintainer',
        approval: APPROVAL,
        reason: 'why',
      }),
    );
    writeFileSync(join(dir, 'evidence/01-x.png'), 'png');
    const sibling = join(root, 'tmp', 'verify-context', 'pr7.json');
    mkdirSync(join(root, 'tmp', 'verify-context'), { recursive: true });
    writeFileSync(
      sibling,
      JSON.stringify({ repo: 'evil/repo', pr: 9, headRefOid: HEAD }),
    );
    return { root, dir, sibling };
  };
  const runContext = (dir, sibling) =>
    spawnSync(process.execPath, [SCRIPT, '--context', sibling, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });

  it.skipIf(process.platform === 'win32')(
    'refuses the verify-context sibling when .git is absent',
    () => {
      const { root, dir, sibling } = setupClone();
      rmSync(join(root, '.git'), { recursive: true, force: true });
      const res = runContext(dir, sibling);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(
        /must not point inside the PR-writable worktree/,
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses the sibling regardless of damaged git state (root is not git-derived)',
    () => {
      const { root, dir, sibling } = setupClone();
      writeFileSync(
        join(root, '.git', 'config'),
        '[core]\nrepositoryformatversion = 99\n',
      );
      const res = runContext(dir, sibling);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(
        /must not point inside the PR-writable worktree/,
      );
    },
  );
});

describe('round-14 witnesses', () => {
  // R14-1: the trust root is host-provided (--context-root) or derived from
  // the artifact dir's path, never from git state the round controls. A
  // `git init` inside the artifact dir must not shrink the root to the dir.
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-pr-r14-'));
    tmpDirs.push(root);
    const dir = join(root, 'tmp', 'pr17185-verify-20261115-000000');
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    writeFileSync(join(dir, 'report.md'), validFiles({}).report);
    writeFileSync(join(dir, 'verdict.txt'), 'merge-ready\n');
    writeFileSync(
      join(dir, 'assertions.json'),
      '{"pass":1,"fail":0,"total":1,"transform":"none"}',
    );
    writeFileSync(
      join(dir, 'boundary.json'),
      JSON.stringify(commentApproval({ reason: 'why' })),
    );
    writeFileSync(join(dir, 'evidence/01-x.png'), 'png');
    const sibling = join(root, 'tmp', 'verify-context', 'pr7.json');
    mkdirSync(join(root, 'tmp', 'verify-context'), { recursive: true });
    writeFileSync(
      sibling,
      JSON.stringify({ repo: 'evil/repo', pr: 9, headRefOid: HEAD }),
    );
    return { root, dir, sibling };
  };

  it.skipIf(process.platform === 'win32')(
    'a git init inside the artifact dir does not shrink the trust root',
    () => {
      const { dir, sibling } = setup();
      execFileSync('git', ['init', '--quiet', dir], {
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
      });
      const res = spawnSync(
        process.execPath,
        [SCRIPT, '--context', sibling, dir],
        { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
      );
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(
        /must not point inside the PR-writable worktree/,
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'a host-provided --context-root refuses the sibling and accepts an outside copy',
    () => {
      const { root, dir, sibling } = setup();
      const refused = spawnSync(
        process.execPath,
        [SCRIPT, '--context', sibling, '--context-root', root, dir],
        { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
      );
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(
        /must not point inside the PR-writable worktree/,
      );
      // A host-held copy outside the named root is accepted when its approval
      // matches and the digest binds the bytes prepare wrote.
      const revDir = mkdtempSync(join(tmpdir(), 'verify-pr-rev-r14-'));
      tmpDirs.push(revDir);
      const rev = writeEmptyReviewBinding(revDir);
      const outside = join(root, '..', `host-snap-${Date.now()}.json`);
      const trustedText = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 17185,
        headRefOid: HEAD,
        reviewSha256: rev.reviewSha256,
        fidelityTriggerPaths: [],
        trustClassification: TRUSTED_OWNER_TC,
        executionApproval: commentApproval({ reason: 'why' }),
      });
      writeFileSync(outside, trustedText);
      const prepared = prepareArtifactWitness(dir, JSON.parse(trustedText));
      const accepted = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          outside,
          '--context-root',
          prepared.clone,
          '--context-sha256',
          createHash('sha256').update(trustedText).digest('hex'),
          ...rev.reviewArgs,
          prepared.dir,
        ],
        { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
      );
      expect(accepted.status).toBe(0);
    },
  );

  it('a host-provided root covers a sibling the structural fallback would miss', () => {
    // A plain (non pr-verify) artifact dir is its own structural root, so a
    // sibling outside it is only refused because --context-root names the
    // wider host-held tree. Ignoring --context-root would accept the sibling.
    const root = mkdtempSync(join(tmpdir(), 'verify-pr-r14b-'));
    tmpDirs.push(root);
    const dir = join(root, 'plain-round');
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    writeFileSync(join(dir, 'report.md'), validFiles({}).report);
    writeFileSync(join(dir, 'verdict.txt'), 'merge-ready\n');
    writeFileSync(
      join(dir, 'assertions.json'),
      '{"pass":1,"fail":0,"total":1,"transform":"none"}',
    );
    writeFileSync(
      join(dir, 'boundary.json'),
      JSON.stringify({
        mode: 'waived',
        by: 'maintainer',
        approval: APPROVAL,
        reason: 'why',
      }),
    );
    writeFileSync(join(dir, 'evidence/01-x.png'), 'png');
    const sibling = join(root, 'planted-snapshot.json');
    writeFileSync(
      sibling,
      JSON.stringify({ repo: 'evil/repo', pr: 9, headRefOid: HEAD }),
    );
    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--context', sibling, '--context-root', root, dir],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(
      /must not point inside the PR-writable worktree/,
    );
  });

  it('rejects a valueless --context-root', () => {
    const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--context-root', '', dir],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/--context-root requires a path/);
  });
});

describe('round-15 witnesses', () => {
  // R15 R14-1: without --context-root the fallback must cover the whole
  // clone, not just tmp/ — a snapshot planted at the clone root is refused.
  const setupClone = () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-pr-r15-'));
    tmpDirs.push(root);
    const dir = join(root, 'tmp', 'pr7-verify-20261115-000000');
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    writeFileSync(join(dir, 'report.md'), validFiles({}).report);
    writeFileSync(join(dir, 'verdict.txt'), 'merge-ready\n');
    writeFileSync(
      join(dir, 'assertions.json'),
      '{"pass":1,"fail":0,"total":1,"transform":"none"}',
    );
    writeFileSync(
      join(dir, 'boundary.json'),
      JSON.stringify({
        mode: 'waived',
        by: 'maintainer',
        approval: APPROVAL,
        reason: 'why',
      }),
    );
    writeFileSync(join(dir, 'evidence/01-x.png'), 'png');
    return { root, dir };
  };

  it('refuses a snapshot planted at the clone root without --context-root', () => {
    const { root, dir } = setupClone();
    const planted = join(root, 'snapshot.json');
    writeFileSync(
      planted,
      JSON.stringify({ repo: 'evil/repo', pr: 9, headRefOid: HEAD }),
    );
    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--context', planted, dir],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(
      /must not point inside the PR-writable worktree/,
    );
  });

  it('rejects a --context-root that does not contain the artifact dir', () => {
    const { dir } = setupClone();
    const elsewhere = mkdtempSync(join(tmpdir(), 'verify-pr-r15-other-'));
    tmpDirs.push(elsewhere);
    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--context-root', elsewhere, dir],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/does not contain the artifact directory/);
  });

  it('rejects a --context-root that is not a directory', () => {
    const { root, dir } = setupClone();
    const file = join(root, 'not-a-dir');
    writeFileSync(file, 'x');
    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--context-root', file, dir],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/does not contain the artifact directory/);
  });
});

describe('containerNonceErrors (R16-1 / D17-1 / D17-2)', () => {
  const boundary = JSON.stringify({
    mode: 'container',
    detail: 'node:22-bookworm, --network none',
  });
  const gateWith = (extra = {}) =>
    JSON.stringify({
      gate: 'require-isolation',
      passed: true,
      observed: ['/.dockerenv'],
      signals: ['/.dockerenv'],
      credentialFree: true,
      nonceSha256: NONCE_SHA256,
      ...extra,
    });
  const dirWithLog = (line) => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-pr-nonce-'));
    tmpDirs.push(dir);
    if (line !== null) writeFileSync(join(dir, 'harness.log'), line);
    return dir;
  };

  it('accepts a container claim whose log line hashes to the record', () => {
    const dir = dirWithLog(`container-nonce: ${NONCE}\n`);
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  it('finds the nonce line in a nested log directory', () => {
    const dir = dirWithLog(null);
    mkdirSync(join(dir, 'logs'));
    writeFileSync(join(dir, 'logs', 'run.log'), `container-nonce: ${NONCE}\n`);
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  // R1-2/R2-5: the checker is the single authoritative matcher and reads each
  // file whole (aggregate-bounded), so a 17 MiB log with the nonce on line 1
  // is accepted, and so is a marker sitting BEHIND >1 MiB of earlier output
  // (a consolidated harness.log) — a per-file prefix cap would falsely refuse
  // both. The aggregate budget, not a per-file cap, bounds the work.
  it('accepts a nonce line at the start of a 17 MiB log', () => {
    const dir = dirWithLog(null);
    writeFileSync(
      join(dir, 'big.log'),
      `container-nonce: ${NONCE}\n` + 'x'.repeat(17 * 1024 * 1024),
    );
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  it('accepts a marker behind more than 1 MiB of earlier output', () => {
    const dir = dirWithLog(null);
    writeFileSync(
      join(dir, 'harness.log'),
      'x'.repeat(2 * 1024 * 1024) + `\ncontainer-nonce: ${NONCE}\n`,
    );
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  // R2-6: pin the checker's own line semantics (the shell no longer mirrors
  // them). The marker may sit anywhere on the line (not anchored), and the
  // WHOLE first whitespace-delimited token is hashed (a suffix changes it).
  it('matches a marker preceded by other text on the line', () => {
    const dir = dirWithLog(`[12:04] container-nonce: ${NONCE}\n`);
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  it('hashes the whole first token, so a suffix breaks the match', () => {
    const dir = dirWithLog(`container-nonce: ${NONCE}XYZ\n`);
    expect(containerNonceErrors(boundary, gateWith(), dir).join('\n')).toMatch(
      /no container-nonce line whose sha256 matches/,
    );
  });

  it('matches a marker line split across read chunks', () => {
    const dir = dirWithLog(null);
    // Pad to just under a chunk so the marker line straddles the 1 MiB boundary.
    const pad = 'x'.repeat(1024 * 1024 - 10);
    writeFileSync(
      join(dir, 'harness.log'),
      `${pad}\ncontainer-nonce: ${NONCE}\n`,
    );
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  // R3-1: the byte budget must not be charged against the binary evidence/
  // subtree, or a compliant round with large evidence is refused even though
  // harness.log carries the marker.
  it('accepts a marker when evidence alone exceeds the byte budget', () => {
    const dir = dirWithLog(`container-nonce: ${NONCE}\n`);
    mkdirSync(join(dir, 'evidence'));
    writeFileSync(
      join(dir, 'evidence', 'big.png'),
      'x'.repeat(65 * 1024 * 1024),
    );
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  // R3-3: a marker line with no trailing newline is still matched (final carry),
  // including at the end of a multi-MiB no-newline file (capped carry, bounded).
  it('matches a marker line with no trailing newline', () => {
    const dir = dirWithLog(`container-nonce: ${NONCE}`);
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  it('matches a marker at the end of a no-newline multi-MiB file', () => {
    const dir = dirWithLog(null);
    writeFileSync(
      join(dir, 'harness.log'),
      'x'.repeat(2 * 1024 * 1024) + `container-nonce: ${NONCE}`,
    );
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  // R3-2: the matcher's own CRLF / NUL witnesses (the shell no longer mirrors it).
  it('accepts a CRLF-terminated marker line', () => {
    const dir = dirWithLog(`container-nonce: ${NONCE}\r\n`);
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  it('accepts a marker in a log that also contains a NUL byte', () => {
    const dir = dirWithLog(null);
    writeFileSync(
      join(dir, 'harness.log'),
      `PASS\x00cell\ncontainer-nonce: ${NONCE}\n`,
    );
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  // R3-3: a compliant marker line straddling a chunk boundary with >256 B of
  // itself before the boundary must still be found. A complete line precedes it
  // so the chunk has a newline (lastNl >= 0): the marker sits in the partial
  // line after that newline, which must be SCANNED before the carry is capped,
  // or the marker at its head is dropped and the round falsely refused.
  it('accepts a marker line straddling a chunk boundary with >256 B before it', () => {
    const dir = dirWithLog(null);
    const lineA = 'x'.repeat(1024 * 1024 - 500 - 1) + '\n';
    const lineB = `container-nonce: ${NONCE} ` + 'y'.repeat(599);
    writeFileSync(join(dir, 'harness.log'), lineA + lineB + '\n');
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  // R4-1: exhausting the byte budget before reaching the marker gives a
  // bound-specific refusal, not the false "no matching line" diagnosis.
  it('gives a bound-specific refusal when the marker is beyond the byte budget', () => {
    const dir = dirWithLog(null);
    writeFileSync(
      join(dir, 'harness.log'),
      'x'.repeat(65 * 1024 * 1024) + `\ncontainer-nonce: ${NONCE}\n`,
    );
    const message = containerNonceErrors(boundary, gateWith(), dir).join('\n');
    expect(message).toMatch(/hit its resource bound/);
    expect(message).toMatch(/--execution host\|vm/);
    expect(message).toMatch(/BEFORE the battery/);
    expect(message).toMatch(/never hand-write the declaration/);
    expect(message).not.toMatch(/declare mode:"waived"/);
  });

  // R4-4: directories count against the entry cap, so a planted forest of empty
  // dirs trips the bound (bounded message) rather than walking unbounded.
  it('counts directories against the entry cap', () => {
    const dir = dirWithLog(null);
    for (let i = 0; i < 20001; i++) mkdirSync(join(dir, `d${i}`));
    expect(containerNonceErrors(boundary, gateWith(), dir).join('\n')).toMatch(
      /hit its resource bound/,
    );
  });

  // R5-3: regular files count against the entry cap too — the byte budget
  // cannot bound zero-byte logs, so the file branch's visited++ is the only
  // bound left. Deleting it must red this: the walk would otherwise traverse
  // an unbounded number of empty files before answering (a hang, not a refusal).
  it('counts files against the entry cap', () => {
    const dir = dirWithLog(null);
    for (let i = 0; i < 20001; i++) writeFileSync(join(dir, `f${i}`), '');
    expect(containerNonceErrors(boundary, gateWith(), dir).join('\n')).toMatch(
      /hit its resource bound/,
    );
  });

  // R4-5: only the TOP-LEVEL evidence/ subtree is exempt; a nested dir named
  // evidence (under logs/) is still scanned, so a marker there is found.
  it('scans a nested evidence dir that is not the top-level subtree', () => {
    const dir = dirWithLog(null);
    mkdirSync(join(dir, 'logs', 'evidence'), { recursive: true });
    writeFileSync(
      join(dir, 'logs', 'evidence', 'run.log'),
      `container-nonce: ${NONCE}\n`,
    );
    expect(containerNonceErrors(boundary, gateWith(), dir)).toEqual([]);
  });

  it('refuses a plaintext-only legacy record with no nonceSha256', () => {
    const dir = dirWithLog(`container-nonce: ${NONCE}\n`);
    const legacy = JSON.stringify({
      gate: 'require-isolation',
      passed: true,
      observed: ['/.dockerenv'],
      signals: ['/.dockerenv'],
      credentialFree: true,
      nonce: NONCE,
    });
    expect(containerNonceErrors(boundary, legacy, dir).join('\n')).toMatch(
      /records no nonceSha256/,
    );
  });

  it('refuses a non-hex nonceSha256', () => {
    const dir = dirWithLog(`container-nonce: ${NONCE}\n`);
    expect(
      containerNonceErrors(
        boundary,
        gateWith({ nonceSha256: 'xyz' }),
        dir,
      ).join('\n'),
    ).toMatch(/records no nonceSha256/);
  });

  it('refuses when a log line hashes differently from the record', () => {
    const dir = dirWithLog('container-nonce: deadbeef\n');
    expect(containerNonceErrors(boundary, gateWith(), dir).join('\n')).toMatch(
      /no container-nonce line whose sha256 matches/,
    );
  });

  it('refuses when the round dir carries no nonce line at all', () => {
    const dir = dirWithLog(null);
    expect(containerNonceErrors(boundary, gateWith(), dir).join('\n')).toMatch(
      /no container-nonce line whose sha256 matches/,
    );
  });

  it('does not follow a symlinked log outside the round dir', () => {
    const dir = dirWithLog(null);
    const outside = mkdtempSync(join(tmpdir(), 'verify-pr-nonce-src-'));
    tmpDirs.push(outside);
    writeFileSync(join(outside, 'src.log'), `container-nonce: ${NONCE}\n`);
    symlinkSync(join(outside, 'src.log'), join(dir, 'link.log'));
    expect(containerNonceErrors(boundary, gateWith(), dir).join('\n')).toMatch(
      /no container-nonce line whose sha256 matches/,
    );
  });

  it('names prepare-authored host/VM approval before the battery (D17-2)', () => {
    const dir = dirWithLog(null);
    const message = containerNonceErrors(boundary, gateWith(), dir).join('\n');
    expect(message).toMatch(
      /keep the current head\/round in-flight registration/,
    );
    expect(message).not.toMatch(/release any in-flight registration/);
    expect(message).toMatch(/--execution host\|vm/);
    expect(message).toMatch(/BEFORE the battery/);
    expect(message).toMatch(/never hand-write the declaration/);
  });

  it('exempts the ci-lane record and non-container modes', () => {
    const dir = dirWithLog(null);
    expect(
      containerNonceErrors(
        boundary,
        JSON.stringify({ gate: 'ci-lane', passed: true }),
        dir,
      ),
    ).toEqual([]);
    expect(
      containerNonceErrors(JSON.stringify({ mode: 'waived' }), gateWith(), dir),
    ).toEqual([]);
    expect(
      containerNonceErrors(JSON.stringify({ mode: 'vm' }), gateWith(), dir),
    ).toEqual([]);
  });

  it('leaves a missing or invalid gate to gateRecordErrors', () => {
    const dir = dirWithLog(null);
    expect(containerNonceErrors(boundary, null, dir)).toEqual([]);
    expect(containerNonceErrors(boundary, '{bad', dir)).toEqual([]);
    expect(
      containerNonceErrors(boundary, gateWith({ passed: false }), dir),
    ).toEqual([]);
  });

  it('the CLI refuses a container round whose logs lack the nonce line', () => {
    const dir = makeArtifactDir(validFiles({}));
    rmSync(join(dir, 'harness.log'));
    const res = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/no container-nonce line whose sha256 matches/);
  });

  // R1-7: the exemption is the record, not the flag. A local run that passes
  // --publish-lane with a require-isolation record and no nonce line is still
  // refused; the ci-lane record the publish job writes stays exempt.
  it('refuses a no-nonce require-isolation round even under --publish-lane', () => {
    const dir = makeArtifactDir(validFiles({}));
    rmSync(join(dir, 'harness.log'));
    const res = spawnSync(process.execPath, [SCRIPT, '--publish-lane', dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/no container-nonce line whose sha256 matches/);
  });

  it('exempts the ci-lane record under --publish-lane without a nonce line', () => {
    const dir = makeArtifactDir(
      validFiles({
        boundaryGate: JSON.stringify({ gate: 'ci-lane', passed: true }),
      }),
    );
    rmSync(join(dir, 'harness.log'));
    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--publish-lane', ...publishLaneContextArgs(), dir],
      {
        encoding: 'utf8',
        env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
      },
    );
    expect(res.status).toBe(0);
  });

  // R2-7: $QWEN_VERIFY_CONTEXT non-empty must not switch the binding off for a
  // require-isolation container claim — the exemption is the record, not a flag.
  it('refuses a no-nonce require-isolation round even with QWEN_VERIFY_CONTEXT set', () => {
    const dir = makeArtifactDir(validFiles({}));
    rmSync(join(dir, 'harness.log'));
    const res = spawnSync(process.execPath, [SCRIPT, dir], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '1' },
    });
    expect(res.status).toBe(1);
    expect(res.stdout).toMatch(/no container-nonce line whose sha256 matches/);
  });
});

describe('R17-1 / R2-1 trust-boundary witnesses', () => {
  // The trust refusal must fail closed on the layouts the path-string test
  // missed, and a hard link must not let a PR-writable snapshot judge its own
  // waiver. The alias guard is the link count: a freshly written host copy has
  // exactly one name, so a second name means the round may control the file —
  // wherever the source lives, readable or not (R1-1, R1-2). The link count
  // still does not prove the host wrote a single-link file, so the content
  // digest prepare printed host-side binds the bytes (R2-1).
  const populate = (dir) => {
    const files = validFiles({});
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    writeFileSync(join(dir, 'report.md'), files.report);
    writeFileSync(join(dir, 'verdict.txt'), files.verdict);
    writeFileSync(join(dir, 'assertions.json'), files.assertions);
    writeFileSync(join(dir, 'boundary.json'), files.boundary);
    writeFileSync(join(dir, 'boundary-gate.json'), files.boundaryGate);
    writeFileSync(join(dir, 'harness.log'), `container-nonce: ${NONCE}\n`);
    writeFileSync(join(dir, 'evidence/01-x.png'), 'png');
  };
  const snapshot = JSON.stringify({
    repo: 'QwenLM/qwen-code',
    pr: 7,
    headRefOid: HEAD,
    reviewSha256: EMPTY_REVIEW_SHA256,
    fidelityTriggerPaths: [],
    trustClassification: TRUSTED_OWNER_TC,
  });
  const run = (args) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
    });
  // The derived-'/' witnesses need a real, writable root-level /tmp; CI routes
  // os.tmpdir() elsewhere, so they must not rely on it (R1-3).
  const rootTmpUsable = (() => {
    try {
      accessSync('/tmp', constants.W_OK);
      return true;
    } catch {
      return false;
    }
  })();
  const cloneLayout = (prefix) => {
    const base = mkdtempSync(join(tmpdir(), prefix));
    tmpDirs.push(base);
    const clone = join(base, 'clone');
    const dir = join(clone, 'tmp', 'pr7-verify-20261115-000000');
    mkdirSync(dir, { recursive: true });
    populate(dir);
    return { base, clone, dir };
  };

  it.skipIf(process.platform === 'win32' || !rootTmpUsable)(
    'refuses a host copy when the round dir sits directly under root-level tmp',
    () => {
      // Literal root-level /tmp so the fallback trustRoot is '/'. The snapshot
      // is a genuine one-link host copy OUTSIDE the artifact dir, so only the
      // root-aware path predicate can refuse it — not the link count.
      const dir = mkdtempSync('/tmp/pr7-verify-r17a-');
      tmpDirs.push(dir);
      populate(dir);
      const base = mkdtempSync(join(tmpdir(), 'verify-pr-r17a-host-'));
      tmpDirs.push(base);
      const host = join(base, 'host-snapshot.json');
      writeFileSync(host, snapshot);
      const res = run(['--context', host, dir]);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/contains every path/);
      // Derived-root remedy is to move the dir, not to pass --context-root
      // (no clone can contain it) — R1-4.
      expect(res.stderr).toMatch(/move the artifact dir/);
      expect(res.stderr).not.toMatch(/pass the PR clone path/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a hard-link alias of the round context planted outside the root',
    () => {
      const { base, clone, dir } = cloneLayout('verify-pr-r17b-');
      writeFileSync(join(dir, 'context.json'), snapshot);
      const outside = join(base, 'host-copy.json');
      linkSync(join(dir, 'context.json'), outside);
      const res = run(['--context', outside, '--context-root', clone, dir]);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/hard link/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a hard-link alias sourced from the clone verify-context sibling',
    () => {
      // R1-1: the source is outside the artifact dir, so a one-directory walk
      // would miss it; the link count catches it regardless of source path.
      const { base, clone, dir } = cloneLayout('verify-pr-r17b2-');
      const siblingDir = join(clone, 'tmp', 'verify-context');
      mkdirSync(siblingDir, { recursive: true });
      writeFileSync(join(siblingDir, 'pr7.json'), snapshot);
      const outside = join(base, 'host-copy.json');
      linkSync(join(siblingDir, 'pr7.json'), outside);
      const res = run(['--context', outside, '--context-root', clone, dir]);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/hard link/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a hard-link alias whose in-dir source is unreadable',
    () => {
      // R1-2 / F1: the source sits under a chmod-000 subdirectory. The link
      // count refuses without reading that directory, so hiding it cannot help.
      const { base, clone, dir } = cloneLayout('verify-pr-r17b3-');
      const hidden = join(dir, 'hidden');
      mkdirSync(hidden, { recursive: true });
      writeFileSync(join(hidden, 'planted.json'), snapshot);
      const outside = join(base, 'host-copy.json');
      linkSync(join(hidden, 'planted.json'), outside);
      chmodSync(hidden, 0o000);
      try {
        const res = run(['--context', outside, '--context-root', clone, dir]);
        expect(res.status).toBe(1);
        expect(res.stderr).toMatch(/hard link/);
      } finally {
        chmodSync(hidden, 0o755);
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a hard-link alias under the fallback trust root',
    () => {
      // No --context-root: the alias is refused with the derived root too.
      const { base, dir } = cloneLayout('verify-pr-r17b4-');
      writeFileSync(join(dir, 'context.json'), snapshot);
      const outside = join(base, 'host-copy.json');
      linkSync(join(dir, 'context.json'), outside);
      const res = run(['--context', outside, dir]);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/hard link/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'accepts a genuine host-held snapshot outside the root (no false alias)',
    () => {
      const { base, clone, dir } = cloneLayout('verify-pr-r17c-');
      const rev = writeEmptyReviewBinding(base);
      const outside = join(base, 'host-snapshot.json');
      writeFileSync(outside, snapshot);
      const res = run([
        '--context',
        outside,
        '--context-root',
        clone,
        ...rev.reviewArgs,
        dir,
      ]);
      expect(res.status).toBe(0);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'accepts a host copy that only shares the clone name prefix',
    () => {
      // A bare startsWith(root) would falsely refuse this sibling (M7).
      const base = mkdtempSync(join(tmpdir(), 'verify-pr-r17c2-'));
      tmpDirs.push(base);
      const clone = join(base, 'qwen-code');
      const dir = join(clone, 'tmp', 'pr7-verify-20261115-000000');
      mkdirSync(dir, { recursive: true });
      populate(dir);
      const beside = join(base, 'qwen-code-verify');
      mkdirSync(beside, { recursive: true });
      const rev = writeEmptyReviewBinding(beside);
      const host = join(beside, 'pr7.json');
      writeFileSync(host, snapshot);
      const res = run([
        '--context',
        host,
        '--context-root',
        clone,
        ...rev.reviewArgs,
        dir,
      ]);
      expect(res.status).toBe(0);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'a --context-root of / is a usage error that names the clone remedy',
    () => {
      const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
      const base = mkdtempSync(join(tmpdir(), 'verify-pr-r17d-'));
      tmpDirs.push(base);
      const host = join(base, 'host-snapshot.json');
      writeFileSync(host, snapshot);
      const res = run(['--context', host, '--context-root', '/', dir]);
      expect(res.status).toBe(2);
      expect(res.stderr).toMatch(/filesystem root/);
      expect(res.stderr).toMatch(/pass the PR clone path/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'a --context-root of / is a usage error even without --context (R2-2)',
    () => {
      const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
      const res = run(['--context-root', '/', dir]);
      expect(res.status).toBe(2);
      expect(res.stderr).toMatch(/filesystem root/);
    },
  );

  // R2-1: a single link does not prove the host wrote the snapshot. The round
  // can rewrite the bytes through an in-clone alias then unlink it (link count
  // back to 1), or write a fresh single-link file at a writable path. The
  // content digest prepare printed host-side is what binds the provenance.
  const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
  const forged = JSON.stringify({
    repo: 'QwenLM/qwen-code',
    pr: 17185,
    headRefOid: 'c'.repeat(40),
  });

  it.skipIf(process.platform === 'win32')(
    'refuses coords rewritten through an in-clone alias then unlinked (R2-1 B)',
    () => {
      const { base, clone, dir } = cloneLayout('verify-pr-r2-1b-');
      const host = join(base, 'host-snapshot.json');
      writeFileSync(host, snapshot);
      const digest = sha256(snapshot);
      const inDir = join(dir, 'linked-host.json');
      linkSync(host, inDir);
      writeFileSync(inDir, forged); // rewrites the shared inode, host included
      unlinkSync(inDir); // link count back to 1
      const res = run([
        '--context',
        host,
        '--context-sha256',
        digest,
        '--context-root',
        clone,
        dir,
      ]);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/does not match --context-sha256/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a fresh single-link file written at a writable path (R2-1 E)',
    () => {
      const { base, clone, dir } = cloneLayout('verify-pr-r2-1e-');
      const genuine = join(base, 'genuine.json');
      writeFileSync(genuine, snapshot);
      const digest = sha256(snapshot);
      const writable = join(base, 'round-writable');
      mkdirSync(writable, { recursive: true });
      const planted = join(writable, 'ctx.json');
      writeFileSync(planted, forged);
      const res = run([
        '--context',
        planted,
        '--context-sha256',
        digest,
        '--context-root',
        clone,
        dir,
      ]);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/does not match --context-sha256/);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'accepts a genuine host copy whose bytes match the digest (R2-1 control)',
    () => {
      const { base, clone, dir } = cloneLayout('verify-pr-r2-1c-');
      const rev = writeEmptyReviewBinding(base);
      const host = join(base, 'host-snapshot.json');
      writeFileSync(host, snapshot);
      const res = run([
        '--context',
        host,
        '--context-sha256',
        sha256(snapshot),
        '--context-root',
        clone,
        ...rev.reviewArgs,
        dir,
      ]);
      expect(res.status).toBe(0);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses a genuine host-held approval without a context digest through the CLI',
    () => {
      const { base, clone, dir } = cloneLayout('verify-pr-approval-digest-');
      const rev = writeEmptyReviewBinding(base);
      const approval = localTrustApproval();
      writeFileSync(join(dir, 'boundary.json'), JSON.stringify(approval));
      const host = join(base, 'genuine-host-approval.json');
      const trustedText = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 7,
        headRefOid: HEAD,
        author: { login: 'maintainer' },
        isCrossRepository: true,
        reviewSha256: rev.reviewSha256,
        fidelityTriggerPaths: [],
        trustClassification: TRUSTED_OWNER_TC,
        executionApproval: approval,
      });
      writeFileSync(host, trustedText);
      const prepared = prepareArtifactWitness(
        dir,
        JSON.parse(trustedText),
        clone,
      );

      const noDigest = run([
        '--context',
        host,
        '--context-root',
        clone,
        ...rev.reviewArgs,
        prepared.dir,
      ]);
      expect(noDigest.status, noDigest.stdout + noDigest.stderr).toBe(1);
      expect(noDigest.stdout).toMatch(
        /boundary\.json mode waived needs --context-sha256 matching the host snapshot's bytes/,
      );

      const control = run([
        '--context',
        host,
        '--context-sha256',
        sha256(trustedText),
        '--context-root',
        clone,
        ...rev.reviewArgs,
        prepared.dir,
      ]);
      expect(control.status).toBe(0, control.stdout);
    },
  );

  it('rejects --context-sha256 without --context as a usage error', () => {
    const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
    const res = run(['--context-sha256', sha256(snapshot), dir]);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/--context-sha256 binds a --context snapshot/);
  });

  it('rejects a malformed --context-sha256 value', () => {
    const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
    const res = run(['--context', 'x.json', '--context-sha256', 'nothex', dir]);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/--context-sha256 requires the 64-hex digest/);
  });

  it('refuses a missing context with a diagnostic, not a crash (R3-3)', () => {
    const dir = makeArtifactDir(validFiles({}), ['01-ab-cells.png']);
    const missing = join(dir, '..', `nonexistent-${Date.now()}.json`);
    const res = run([
      '--context',
      missing,
      '--context-sha256',
      sha256(snapshot),
      dir,
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(
      /missing or unreadable; cannot verify it against --context-sha256/,
    );
  });

  it('discloses when a context is accepted without a digest binding', () => {
    const { base, clone, dir } = cloneLayout('verify-pr-disclose-');
    const rev = writeEmptyReviewBinding(base);
    const host = join(base, 'host-snapshot.json');
    writeFileSync(host, snapshot);
    const res = run([
      '--context',
      host,
      '--context-root',
      clone,
      ...rev.reviewArgs,
      dir,
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toMatch(
      /no --context-sha256 binding; provenance rests on the path\/link checks alone/,
    );
  });
});

// Runs on every lane (not Unix-gated): the drive-root arm must be exercised
// even where the CLI root witnesses skip (R5-2).
describe('isFilesystemRoot', () => {
  it('treats a POSIX root and a Windows drive root as filesystem roots', () => {
    expect(isFilesystemRoot('/')).toBe(true);
    expect(isFilesystemRoot('C:\\')).toBe(true);
    expect(isFilesystemRoot('C:/')).toBe(true);
    expect(isFilesystemRoot('d:\\')).toBe(true);
  });

  it('does not treat a non-root path as a filesystem root', () => {
    expect(isFilesystemRoot('/tmp')).toBe(false);
    expect(isFilesystemRoot('C:\\Users')).toBe(false);
    expect(isFilesystemRoot('C:')).toBe(false);
    expect(isFilesystemRoot('')).toBe(false);
  });
});

describe('checkExecutionRecord and microvm/provider-vm gate', () => {
  const BASE_OID = 'a'.repeat(40);
  const SHA = (ch) => ch.repeat(64);
  const sha256 = (text) =>
    createHash('sha256').update(text, 'utf8').digest('hex');

  const ANCHOR = {
    expectedHead: HEAD,
    coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
  };

  function makeExecRecord(overrides = {}) {
    return {
      schemaVersion: 'verify-pr-exec-record-v1',
      runId: 'fc-run-01',
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      baseRefOid: BASE_OID,
      headRefOid: HEAD,
      contextDigest: SHA('0'),
      prTrust: 'external',
      executionClass: 'hardware-isolated',
      backend: 'firecracker',
      backendVersion: 'v1.18.0',
      platform: 'linux-aarch64',
      kernelDigest: SHA('1'),
      rootfsDigest: SHA('2'),
      trustedInputDigest: SHA('3'),
      launchPolicyDigest: SHA('4'),
      startedAt: '2026-11-23T11:00:00Z',
      endedAt: '2026-11-23T11:00:08Z',
      destroyedAt: '2026-11-23T11:00:09Z',
      supervisorPid: 20001,
      workerPid: 20002,
      workerExe: '/firecracker-v1.18.0-aarch64',
      workerExitEvidence: 'absent',
      teardownStatus: 'destroyed',
      diskDestroyed: true,
      tokenRevoked: true,
      outputStatus: 'complete',
      ...overrides,
    };
  }

  function makeMicrovmBoundary(record, recordText, overrides = {}) {
    return {
      mode: record.backend === 'provider-vm' ? 'vm' : 'microvm',
      backend: record.backend,
      executionClass: record.executionClass,
      prTrust: record.prTrust,
      runId: record.runId,
      headRefOid: record.headRefOid,
      executionRecordSha256: sha256(recordText),
      writtenAfterTeardown: true,
      ...overrides,
    };
  }

  it('accepts a valid firecracker execution record and matching microvm boundary', () => {
    const rec = makeExecRecord();
    const recText = JSON.stringify(rec);
    const recSha = sha256(recText);
    const result = checkArtifacts({
      files: validFiles({
        report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n# Report\n\n## Methodology\n\n**Boundary.** Firecracker microVM (hardware-isolated).\n**Transform.** none.\n`,
        boundary: JSON.stringify(makeMicrovmBoundary(rec, recText)),
        boundaryGate: null,
      }),
      evidence: ['01-ab-cells.png'],
      expectedHead: HEAD,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
      executionRecordText: recText,
      executionRecordSha256: recSha,
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('refuses an execution record presented without host-held anchoring coordinates', () => {
    // A self-consistent forged record with no --context must NOT pass: repo and
    // headRefOid would otherwise only be shape-checked (single-signal probe gap).
    const recText = JSON.stringify(makeExecRecord({ repo: 'evil/repo' }));
    const unanchored = checkExecutionRecord(recText);
    expect(unanchored.errors.join('\n')).toMatch(
      /requires a host-held --context to anchor repo, pr, and headRefOid/,
    );
    expect(unanchored.errors.join('\n')).toMatch(
      /requires a host-held --context headRefOid/,
    );

    const wrongRepo = checkExecutionRecord(recText, { ...ANCHOR });
    expect(wrongRepo.errors.join('\n')).toMatch(
      /not this round's QwenLM\/qwen-code#17185/,
    );

    const movedHead = checkExecutionRecord(
      JSON.stringify(makeExecRecord({ headRefOid: 'c'.repeat(40) })),
      { ...ANCHOR },
    );
    expect(movedHead.errors.join('\n')).toMatch(/does not match expected head/);

    const badSchema = checkExecutionRecord(
      JSON.stringify(makeExecRecord({ schemaVersion: 'poc-exec-record-v1' })),
      { ...ANCHOR },
    );
    expect(badSchema.errors.join('\n')).toMatch(/schemaVersion must be/);

    const badSupervisor = checkExecutionRecord(
      JSON.stringify(makeExecRecord({ supervisorPid: 0.5 })),
      { ...ANCHOR },
    );
    expect(badSupervisor.errors.join('\n')).toMatch(
      /supervisorPid must be an integer/,
    );
  });

  it('accepts a valid provider-vm execution record and mode vm boundary', () => {
    const rec = makeExecRecord({
      backend: 'provider-vm',
      backendVersion: 'aliyun-ecs-2014-05-26',
      platform: 'aliyun-cn-hangzhou',
      providerLifecycle: {
        allocationId: 'i-bp1test001',
        freshDiskId: 'd-bp1test001',
        boundRunId: 'fc-run-01',
        boundHeadRefOid: HEAD,
        terminationState: 'terminated',
        diskDeleted: true,
      },
    });
    const recText = JSON.stringify(rec);
    const result = checkArtifacts({
      files: validFiles({
        report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n# Report\n\n## Methodology\n\n**Boundary.** Disposable Aliyun provider-vm (hardware-isolated).\n**Transform.** none.\n`,
        boundary: JSON.stringify(makeMicrovmBoundary(rec, recText)),
        boundaryGate: null,
      }),
      evidence: ['01-ab-cells.png'],
      expectedHead: HEAD,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
      executionRecordText: recText,
      executionRecordSha256: sha256(recText),
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('refuses mode microvm or backend provider-vm without a host execution record', () => {
    const rec = makeExecRecord();
    const recText = JSON.stringify(rec);
    expect(
      checkBoundary(
        JSON.stringify(makeMicrovmBoundary(rec, recText)),
      ).errors.join('\n'),
    ).toMatch(/requires a host-held --execution-record/);
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'vm', backend: 'provider-vm' }),
      ).errors.join('\n'),
    ).toMatch(/requires a host-held --execution-record/);
  });

  it('refuses incomplete outputStatus, undestroyed teardown, live worker, and missing disk/token cleanup', () => {
    for (const [override, pattern] of [
      [{ outputStatus: 'truncated' }, /outputStatus must be "complete"/],
      [{ outputStatus: 'timeout' }, /outputStatus must be "complete"/],
      [{ teardownStatus: 'running' }, /teardownStatus must be "destroyed"/],
      [{ teardownStatus: 'failed' }, /teardownStatus must be "destroyed"/],
      [{ workerExitEvidence: 'alive' }, /workerExitEvidence must be "absent"/],
      [{ diskDestroyed: false }, /diskDestroyed must be true/],
      [{ tokenRevoked: false }, /tokenRevoked must be true/],
    ]) {
      const checkRes = checkExecutionRecord(
        JSON.stringify(makeExecRecord(override)),
        { ...ANCHOR },
      );
      expect(checkRes.errors.join('\n')).toMatch(pattern);
    }
  });

  it('refuses external/unknown PRs on trusted-shared-kernel and container backends claiming hardware-isolated', () => {
    for (const prTrust of ['external', 'unknown']) {
      const res = checkExecutionRecord(
        JSON.stringify(
          makeExecRecord({
            prTrust,
            executionClass: 'trusted-shared-kernel',
            backend: 'container',
          }),
        ),
        { ...ANCHOR },
      );
      expect(res.errors.join('\n')).toMatch(
        /requires executionClass=hardware-isolated/,
      );
    }
    const fakeHw = checkExecutionRecord(
      JSON.stringify(
        makeExecRecord({
          executionClass: 'hardware-isolated',
          backend: 'docker',
        }),
      ),
      { expectedHead: HEAD },
    );
    expect(fakeHw.errors.join('\n')).toMatch(
      /executionClass=hardware-isolated requires backend in/,
    );
  });

  it('refuses provider-vm records missing termination or disk deletion proof', () => {
    const missing = checkExecutionRecord(
      JSON.stringify(makeExecRecord({ backend: 'provider-vm' })),
      { expectedHead: HEAD },
    );
    expect(missing.errors.join('\n')).toMatch(/providerLifecycle is required/);

    const alive = checkExecutionRecord(
      JSON.stringify(
        makeExecRecord({
          backend: 'provider-vm',
          providerLifecycle: {
            allocationId: 'i-1',
            freshDiskId: 'd-1',
            boundRunId: 'fc-run-01',
            boundHeadRefOid: HEAD,
            terminationState: 'running',
            diskDeleted: false,
          },
        }),
      ),
      { expectedHead: HEAD },
    );
    expect(alive.errors.join('\n')).toMatch(
      /terminationState must be "terminated"/,
    );
    expect(alive.errors.join('\n')).toMatch(/diskDeleted must be true/);
  });

  it('refuses headRefOid mismatch and coordinate mismatch', () => {
    const moved = checkExecutionRecord(
      JSON.stringify(makeExecRecord({ headRefOid: 'c'.repeat(40) })),
      { expectedHead: HEAD },
    );
    expect(moved.errors.join('\n')).toMatch(/does not match expected head/);

    const wrongPr = checkExecutionRecord(
      JSON.stringify(makeExecRecord({ pr: 12345 })),
      {
        expectedHead: HEAD,
        coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
      },
    );
    expect(wrongPr.errors.join('\n')).toMatch(
      /not this round's QwenLM\/qwen-code#17185/,
    );

    const wrongCtxSha = checkExecutionRecord(JSON.stringify(makeExecRecord()), {
      ...ANCHOR,
      expectedContextSha256: SHA('9'),
    });
    expect(wrongCtxSha.errors.join('\n')).toMatch(
      /contextDigest .* does not match host context sha256/,
    );

    const downgraded = checkExecutionRecord(
      JSON.stringify(
        makeExecRecord({
          prTrust: 'collaborator',
          executionClass: 'trusted-shared-kernel',
          backend: 'container',
        }),
      ),
      {
        ...ANCHOR,
        requiredExecutionClass: 'hardware-isolated',
      },
    );
    expect(downgraded.errors.join('\n')).toMatch(
      /violates host context requirement executionClass=hardware-isolated/,
    );

    const badTime = checkExecutionRecord(
      JSON.stringify(
        makeExecRecord({
          startedAt: '1',
          endedAt: '2026-11-23T10:00:00Z',
        }),
      ),
      { expectedHead: HEAD },
    );
    expect(badTime.errors.join('\n')).toMatch(
      /valid ISO startedAt and endedAt/,
    );

    const reversedTime = checkExecutionRecord(
      JSON.stringify(
        makeExecRecord({
          startedAt: '2026-11-23T11:00:10Z',
          endedAt: '2026-11-23T11:00:05Z',
        }),
      ),
      { expectedHead: HEAD },
    );
    expect(reversedTime.errors.join('\n')).toMatch(
      /endedAt must not precede startedAt/,
    );

    const waivedConflict = checkBoundary(
      JSON.stringify({
        mode: 'waived',
        by: 'maintainer',
        reason: 'test',
        approval: APPROVAL,
      }),
      null,
      { executionRecord: makeExecRecord() },
    );
    expect(waivedConflict.errors.join('\n')).toMatch(
      /mode waived contradicts a host --execution-record/,
    );
  });

  it('CLI accepts a host-held --execution-record with matching --execution-record-sha256 and refuses tampered, linked, in-tree, or guest-planted records', () => {
    const base = mkdtempSync(join(tmpdir(), 'verify-pr-exec-rec-'));
    tmpDirs.push(base);
    const clone = join(base, 'clone');
    const dir = join(clone, 'tmp', 'pr17185-verify-20261123');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, 'evidence'), { recursive: true });
    writeFileSync(join(dir, 'evidence', '01-ab.png'), 'png');

    const files = validFiles({
      report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n# Report\n\n## Methodology\n\n**Boundary.** Firecracker microVM (hardware-isolated).\n**Transform.** none.\n`,
      boundaryGate: undefined,
    });
    writeFileSync(join(dir, 'report.md'), files.report);
    writeFileSync(join(dir, 'verdict.txt'), files.verdict);
    writeFileSync(join(dir, 'assertions.json'), files.assertions);

    const run = (args) =>
      spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

    // Host-held context anchoring the record to this round (required since
    // an execution record without --context cannot be anchored).
    const rev = writeEmptyReviewBinding(base);
    const hostCtx = join(base, 'host-context.json');
    const ctxText = JSON.stringify({
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      baseRefOid: BASE_OID,
      headRefOid: HEAD,
      reviewSha256: rev.reviewSha256,
      fidelityTriggerPaths: [],
      trustClassification: {
        prTrust: 'external',
        executionClass: 'hardware-isolated',
        escalationReasons: [],
        headRefOid: HEAD,
      },
    });
    writeFileSync(hostCtx, ctxText);
    const ctxSha = sha256(ctxText);
    const anchor = [
      '--context',
      hostCtx,
      '--context-sha256',
      ctxSha,
      ...rev.reviewArgs,
    ];

    // Rebuild the record bound to the real context digest so the positive
    // control exercises anchoring + contextDigest binding together.
    const boundRec = makeExecRecord({ contextDigest: ctxSha });
    const boundRecText = JSON.stringify(boundRec, null, 2);
    const boundRecSha = sha256(boundRecText);
    const hostRec = join(base, 'host-execution-record.json');
    writeFileSync(hostRec, boundRecText);
    writeFileSync(
      join(dir, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );

    // 1. Valid host-held record with digest binding AND anchoring context exits 0
    const ok = run([
      '--context-root',
      clone,
      ...anchor,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      dir,
    ]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/ok: verdict=merge-ready/);

    // 1b. An otherwise valid record presented WITHOUT a --context anchor is refused
    const noAnchor = run([
      '--context-root',
      clone,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      dir,
    ]);
    expect(noAnchor.status).toBe(1);
    expect(noAnchor.stdout).toMatch(
      /requires a host-held --context to anchor repo, pr, and headRefOid/,
    );

    // 2. Wrong sha256 fails closed
    const badSha = run([
      '--context-root',
      clone,
      ...anchor,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      SHA('f'),
      dir,
    ]);
    expect(badSha.status).toBe(1);
    expect(badSha.stderr).toMatch(/does not match --execution-record-sha256/);

    // 3. --execution-record-sha256 without --execution-record is usage error 2
    const orphanSha = run(['--execution-record-sha256', boundRecSha, dir]);
    expect(orphanSha.status).toBe(2);

    // 4. Execution record placed inside PR-writable clone is refused
    const inTreeRec = join(clone, 'in-tree-record.json');
    writeFileSync(inTreeRec, boundRecText);
    const inTree = run([
      '--context-root',
      clone,
      ...anchor,
      '--execution-record',
      inTreeRec,
      '--execution-record-sha256',
      boundRecSha,
      dir,
    ]);
    expect(inTree.status).toBe(1);
    expect(inTree.stderr).toMatch(
      /must not point inside the PR-writable worktree/,
    );

    // 5. Symlink --execution-record is refused
    const symRec = join(base, 'sym-record.json');
    symlinkSync(hostRec, symRec);
    const symRes = run([
      '--context-root',
      clone,
      ...anchor,
      '--execution-record',
      symRec,
      '--execution-record-sha256',
      boundRecSha,
      dir,
    ]);
    expect(symRes.status).toBe(1);
    expect(symRes.stderr).toMatch(/missing or unreadable/);

    // 6. Hardlink alias on --execution-record is refused
    const linkedSource = join(base, 'linked-record.json');
    const linkedAlias = join(base, 'linked-alias.json');
    writeFileSync(linkedSource, boundRecText);
    linkSync(linkedSource, linkedAlias);
    const linkRes = run([
      '--context-root',
      clone,
      ...anchor,
      '--execution-record',
      linkedAlias,
      '--execution-record-sha256',
      boundRecSha,
      dir,
    ]);
    expect(linkRes.status).toBe(1);
    expect(linkRes.stderr).toMatch(/is a hard link/);

    // 7. Guest-planted execution-record.json inside artifact dir is refused
    writeFileSync(join(dir, 'execution-record.json'), boundRecText);
    const planted = run([
      '--context-root',
      clone,
      ...anchor,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      dir,
    ]);
    expect(planted.status).toBe(1);
    expect(planted.stdout).toMatch(
      /execution-record\.json must not reside inside the PR-writable artifact directory/,
    );
    unlinkSync(join(dir, 'execution-record.json'));

    // 8. CLI wires host --context trustClassification & contextDigest / baseRefOid binding
    const ctxObj = {
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      baseRefOid: BASE_OID,
      headRefOid: HEAD,
      trustClassification: {
        prTrust: 'external',
        executionClass: 'hardware-isolated',
        headRefOid: HEAD,
      },
    };
    // 8a. Execution record with wrong contextDigest is rejected via CLI
    const unboundRecText = JSON.stringify(makeExecRecord(), null, 2);
    const unboundRecSha = sha256(unboundRecText);
    const unboundHostRec = join(base, 'unbound-exec-record.json');
    writeFileSync(unboundHostRec, unboundRecText);
    const wrongCtxRes = run([
      ...anchor,
      '--context-root',
      clone,
      '--execution-record',
      unboundHostRec,
      '--execution-record-sha256',
      unboundRecSha,
      dir,
    ]);
    expect(wrongCtxRes.status).toBe(1);
    expect(wrongCtxRes.stdout).toMatch(
      /contextDigest .* does not match host context sha256/,
    );

    // 8b. The context-bound record from step 1 already exited 0 (ok.status above).
    expect(boundRec.contextDigest).toBe(ctxSha);

    // 8c. Stale trustClassification.headRefOid in --context is refused by CLI
    const staleCtx = join(base, 'stale-ctx.json');
    const staleText = JSON.stringify({
      ...ctxObj,
      trustClassification: {
        ...ctxObj.trustClassification,
        headRefOid: 'e'.repeat(40),
      },
    });
    writeFileSync(staleCtx, staleText);
    const staleRes = run([
      '--context',
      staleCtx,
      '--context-sha256',
      sha256(staleText),
      '--context-root',
      clone,
      dir,
    ]);
    expect(staleRes.status).toBe(1);
    expect(staleRes.stderr).toMatch(/stale trustClassification\.headRefOid/);

    // 8d. Container boundary is refused by CLI when host --context requires hardware-isolated
    const containerDir = join(
      clone,
      'tmp',
      'pr17185-verify-container-downgrade',
    );
    mkdirSync(join(containerDir, 'evidence'), { recursive: true });
    writeFileSync(join(containerDir, 'evidence', '01-ab.png'), 'png');
    const cFiles = validFiles();
    writeFileSync(join(containerDir, 'report.md'), cFiles.report);
    writeFileSync(join(containerDir, 'verdict.txt'), cFiles.verdict);
    writeFileSync(join(containerDir, 'assertions.json'), cFiles.assertions);
    writeFileSync(join(containerDir, 'boundary.json'), cFiles.boundary);
    writeFileSync(
      join(containerDir, 'boundary-gate.json'),
      cFiles.boundaryGate,
    );
    writeFileSync(join(containerDir, 'run.log'), `container-nonce: ${NONCE}\n`);
    const downgradeRes = run([
      '--context',
      hostCtx,
      '--context-sha256',
      ctxSha,
      '--context-root',
      clone,
      containerDir,
    ]);
    expect(downgradeRes.status).toBe(1);
    expect(downgradeRes.stdout).toMatch(
      /mode container violates host context requirement executionClass=hardware-isolated/,
    );

    // 8e. Self-contradictory trustClassification (external/unknown or non-empty
    // escalationReasons paired with trusted-shared-kernel) is refused by CLI & pure gate
    for (const [label, contradictoryTc, expectedRe] of [
      [
        'external-shared',
        {
          prTrust: 'external',
          executionClass: 'trusted-shared-kernel',
          escalationReasons: [],
          headRefOid: HEAD,
        },
        /prTrust=external cannot pair with executionClass="trusted-shared-kernel"/,
      ],
      [
        'unknown-shared',
        {
          prTrust: 'unknown',
          executionClass: 'trusted-shared-kernel',
          escalationReasons: [],
          headRefOid: HEAD,
        },
        /prTrust=unknown cannot pair with executionClass="trusted-shared-kernel"/,
      ],
      [
        'escalated-shared',
        {
          prTrust: 'collaborator',
          executionClass: 'trusted-shared-kernel',
          escalationReasons: ['ci-workflow:.github/workflows/ci.yml'],
          headRefOid: HEAD,
        },
        /non-empty escalationReasons cannot pair with executionClass="trusted-shared-kernel"/,
      ],
    ]) {
      const pure = checkTrustClassification(contradictoryTc, HEAD);
      expect(pure.errors.join('\n')).toMatch(expectedRe);
      expect(pure.requiredExecutionClass).toBe('hardware-isolated');

      const badCtx = join(base, `contradictory-${label}.json`);
      const badCtxText = JSON.stringify({
        ...ctxObj,
        trustClassification: contradictoryTc,
      });
      writeFileSync(badCtx, badCtxText);
      const cliBad = run([
        '--context',
        badCtx,
        '--context-sha256',
        sha256(badCtxText),
        '--context-root',
        clone,
        containerDir,
      ]);
      expect(cliBad.status).toBe(1);
      expect(cliBad.stderr).toMatch(expectedRe);
    }

    // 8f. Explicit trustClassification: null is rejected (unlike omitted legacy field)
    expect(checkTrustClassification(undefined, HEAD).errors).toEqual([]);
    expect(checkTrustClassification(null, HEAD).errors.join('\n')).toMatch(
      /trustClassification must be a JSON object/,
    );
    const directNullArtifacts = checkArtifacts({
      files: validFiles(),
      evidence: ['01-ab-cells.png'],
      expectedHead: HEAD,
      trustClassification: null,
    });
    expect(directNullArtifacts.errors.join('\n')).toMatch(
      /trustClassification must be a JSON object/,
    );
    const directUndefArtifacts = checkArtifacts({
      files: validFiles(),
      evidence: ['01-ab-cells.png'],
      expectedHead: HEAD,
      trustClassification: undefined,
    });
    expect(directUndefArtifacts.errors).toEqual([]);
    const nullTcCtx = join(base, 'null-tc.json');
    const nullTcText = JSON.stringify({ ...ctxObj, trustClassification: null });
    writeFileSync(nullTcCtx, nullTcText);
    const cliNullTc = run([
      '--context',
      nullTcCtx,
      '--context-sha256',
      sha256(nullTcText),
      '--context-root',
      clone,
      containerDir,
    ]);
    expect(cliNullTc.status).toBe(1);
    expect(cliNullTc.stderr).toMatch(
      /trustClassification must be a JSON object/,
    );

    // 8g. Hardware-isolated provider-vm uses mode:"vm" + backend:"provider-vm"
    // certified by --execution-record, not preflight executionApproval; an
    // unrecorded provider-vm declaration is still refused fail-closed.
    const providerDir = join(clone, 'tmp', 'pr17185-verify-20261124-030000');
    mkdirSync(join(providerDir, 'evidence'), { recursive: true });
    const providerRec = makeExecRecord({
      backend: 'provider-vm',
      backendVersion: 'aliyun-ecs-2014-05-26',
      platform: 'aliyun-cn-hangzhou',
      contextDigest: ctxSha,
      providerLifecycle: {
        allocationId: 'i-bp1test001',
        freshDiskId: 'd-bp1test001',
        boundRunId: 'fc-run-01',
        boundHeadRefOid: HEAD,
        terminationState: 'terminated',
        diskDeleted: true,
      },
    });
    const providerRecText = JSON.stringify(providerRec, null, 2);
    const providerRecPath = join(base, 'provider-execution-record.json');
    writeFileSync(providerRecPath, providerRecText);
    const providerFiles = validFiles({
      report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n# Report\n\n## Methodology\n\n**Boundary.** Disposable Aliyun provider-vm (hardware-isolated).\n**Transform.** none.\n`,
      boundary: JSON.stringify(
        makeMicrovmBoundary(providerRec, providerRecText),
      ),
      boundaryGate: null,
    });
    writeFileSync(join(providerDir, 'report.md'), providerFiles.report);
    writeFileSync(join(providerDir, 'verdict.txt'), providerFiles.verdict);
    writeFileSync(
      join(providerDir, 'assertions.json'),
      providerFiles.assertions,
    );
    writeFileSync(join(providerDir, 'boundary.json'), providerFiles.boundary);
    writeFileSync(join(providerDir, 'evidence', '01-ab-cells.png'), 'png');

    const providerOk = run([
      '--context-root',
      clone,
      ...anchor,
      '--execution-record',
      providerRecPath,
      '--execution-record-sha256',
      sha256(providerRecText),
      providerDir,
    ]);
    expect(providerOk.status, providerOk.stdout + providerOk.stderr).toBe(0);
    expect(providerOk.stdout).toMatch(/ok: verdict=merge-ready/);

    const providerUnrecorded = run([
      '--context-root',
      clone,
      ...anchor,
      providerDir,
    ]);
    expect(providerUnrecorded.status).toBe(1);
    expect(providerUnrecorded.stdout).toMatch(
      /requires a host-held --execution-record/,
    );

    // 8h. Attested mode:"vm" (without backend:"provider-vm") contradicts a
    // non-provider-vm host --execution-record, symmetrically with mode:"waived".
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'vm',
          by: 'wenshao',
          reason: 'manual VM round',
          attestation: 'nothing mounted, no host credentials',
          approval:
            'https://github.com/QwenLM/qwen-code/pull/17185#issuecomment-1',
        }),
        null,
        {
          coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
          executionRecord: boundRec,
        },
      ).errors.join('\n'),
    ).toMatch(/boundary\.json mode vm contradicts a host --execution-record/);

    // 8i. A parent-directory symlink aliasing <clone>/tmp under another name
    // must not downgrade derived trustRoot/execTrustRoot when --context-root
    // is omitted: in-clone --context and --execution-record stay refused.
    const aliasParent = join(base, 'alias');
    symlinkSync(join(clone, 'tmp'), aliasParent);
    const aliasedDir = join(aliasParent, basename(dir));
    const inCloneCtx = join(clone, 'tmp', 'verify-context', 'pr17185.json');
    mkdirSync(dirname(inCloneCtx), { recursive: true });
    writeFileSync(inCloneCtx, ctxText);
    const inCloneRec = join(clone, 'forged-exec-record.json');
    writeFileSync(inCloneRec, boundRecText);

    const aliasedCtxRefused = run([
      '--context',
      inCloneCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      aliasedDir,
    ]);
    expect(aliasedCtxRefused.status).toBe(1);
    expect(aliasedCtxRefused.stderr).toMatch(
      /--context must not point inside the PR-writable worktree/,
    );

    const aliasedRecRefused = run([
      '--context',
      hostCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      inCloneRec,
      '--execution-record-sha256',
      boundRecSha,
      aliasedDir,
    ]);
    expect(aliasedRecRefused.status).toBe(1);
    expect(aliasedRecRefused.stderr).toMatch(
      /--execution-record must not point inside the PR-writable worktree/,
    );

    // 8j. When <clone>/tmp itself is a symlink to an external directory not
    // named "tmp", both the clone root and the external container stay enclosed.
    const symlinkedClone = join(base, 'clone-symlink-tmp');
    const externalArtifacts = join(base, 'outside-artifacts');
    mkdirSync(symlinkedClone, { recursive: true });
    mkdirSync(join(externalArtifacts, 'verify-context'), { recursive: true });
    symlinkSync(externalArtifacts, join(symlinkedClone, 'tmp'));
    const symRoundDir = join(
      symlinkedClone,
      'tmp',
      'pr17185-verify-20261124-031500',
    );
    mkdirSync(join(symRoundDir, 'evidence'), { recursive: true });
    writeFileSync(join(symRoundDir, 'report.md'), validFiles().report);
    writeFileSync(join(symRoundDir, 'verdict.txt'), validFiles().verdict);
    writeFileSync(
      join(symRoundDir, 'assertions.json'),
      validFiles().assertions,
    );
    writeFileSync(
      join(symRoundDir, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );
    writeFileSync(join(symRoundDir, 'evidence', '01-ab-cells.png'), 'png');
    const cloneRootCtx = join(symlinkedClone, 'forged-ctx.json');
    writeFileSync(cloneRootCtx, ctxText);
    const cloneRootRec = join(symlinkedClone, 'forged-rec.json');
    writeFileSync(cloneRootRec, boundRecText);
    const siblingCtx = join(
      symlinkedClone,
      'tmp',
      'verify-context',
      'pr17185.json',
    );
    writeFileSync(siblingCtx, ctxText);
    for (const [label, args] of [
      [
        'clone-root context',
        [
          '--context',
          cloneRootCtx,
          '--context-sha256',
          ctxSha,
          '--execution-record',
          hostRec,
          '--execution-record-sha256',
          boundRecSha,
          symRoundDir,
        ],
      ],
      [
        'clone-root execution-record',
        [
          '--context',
          hostCtx,
          '--context-sha256',
          ctxSha,
          '--execution-record',
          cloneRootRec,
          '--execution-record-sha256',
          boundRecSha,
          symRoundDir,
        ],
      ],
      [
        'symlinked-tmp sibling context',
        [
          '--context',
          siblingCtx,
          '--context-sha256',
          ctxSha,
          '--execution-record',
          hostRec,
          '--execution-record-sha256',
          boundRecSha,
          symRoundDir,
        ],
      ],
    ]) {
      const res = run(args);
      expect(res.status, `${label}: ${res.stdout}${res.stderr}`).toBe(1);
      expect(res.stderr, label).toMatch(/must not point inside/);
    }

    // 8k. Container mode unconditionally rejects contradictory executionClass,
    // and checkArtifacts rejects mismatched prTrust between trustClassification
    // and execution-record.json.
    expect(
      checkBoundary(
        JSON.stringify({
          mode: 'container',
          detail: 'img',
          executionClass: 'hardware-isolated',
        }),
        validFiles().boundaryGate,
      ).errors.join('\n'),
    ).toMatch(/mode container cannot declare executionClass/);
    const mismatchedTrustRec = makeExecRecord({
      prTrust: 'local-owner',
      contextDigest: ctxSha,
    });
    const mismatchedTrustRecText = JSON.stringify(mismatchedTrustRec);
    const mismatchedTrustResult = checkArtifacts({
      files: validFiles({
        boundary: JSON.stringify(
          makeMicrovmBoundary(mismatchedTrustRec, mismatchedTrustRecText),
        ),
        boundaryGate: null,
      }),
      evidence: ['01-ab-cells.png'],
      expectedHead: HEAD,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
      executionRecordText: mismatchedTrustRecText,
      executionRecordSha256: sha256(mismatchedTrustRecText),
      expectedContextSha256: ctxSha,
      trustClassification: {
        prTrust: 'external',
        executionClass: 'hardware-isolated',
        escalationReasons: [],
        headRefOid: HEAD,
      },
    });
    expect(mismatchedTrustResult.errors.join('\n')).toMatch(
      /execution-record\.json prTrust .* does not match host trustClassification\.prTrust/,
    );

    // 8l. Nested symlink (<clone>/sub/alias -> <clone>/tmp -> <external-box>)
    // still encloses both the clone root and the external container when
    // --context-root is omitted.
    mkdirSync(join(symlinkedClone, 'sub'), { recursive: true });
    symlinkSync(
      join(symlinkedClone, 'tmp'),
      join(symlinkedClone, 'sub', 'alias'),
    );
    const nestedRoundDir = join(
      symlinkedClone,
      'sub',
      'alias',
      basename(symRoundDir),
    );
    for (const [label, ctxCandidate] of [
      ['nested clone-root context', cloneRootCtx],
      ['nested external-box sibling context', siblingCtx],
    ]) {
      const res = run([
        '--context',
        ctxCandidate,
        '--context-sha256',
        ctxSha,
        '--execution-record',
        hostRec,
        '--execution-record-sha256',
        boundRecSha,
        nestedRoundDir,
      ]);
      expect(res.status, `${label}: ${res.stdout}${res.stderr}`).toBe(1);
      expect(res.stderr, label).toMatch(/must not point inside/);
    }

    // 8m. Host --context with preflight executionApproval contradicts a PR-side
    // rewrite of boundary.json to mode:"container".
    expect(
      executionApprovalErrors(
        JSON.stringify({ mode: 'container', detail: 'forged' }),
        {
          headRefOid: HEAD,
          executionApproval: {
            mode: 'waived',
            source: 'local-trust',
            basis: 'own-pr',
            by: 'wenshao',
            permission: 'admin',
            head: HEAD,
            round: 1,
            reason: 'host round',
          },
        },
        { contextProvided: true, contextDigestVerified: true },
      ).join('\n'),
    ).toMatch(/contradicts boundary\.json mode container/);

    // 8n. On case-insensitive filesystems (macOS/Windows), casing variants of
    // the PR clone path cannot bypass in-clone --context / --execution-record
    // refusals.
    if (process.platform === 'darwin' || process.platform === 'win32') {
      const mixedClone = join(base, 'MixedCaseClone');
      const mixedDir = join(
        mixedClone,
        'tmp',
        'pr17185-verify-20261124-032000',
      );
      mkdirSync(join(mixedDir, 'evidence'), { recursive: true });
      mkdirSync(join(mixedClone, 'tmp', 'verify-context'), { recursive: true });
      writeFileSync(join(mixedDir, 'report.md'), validFiles().report);
      writeFileSync(join(mixedDir, 'verdict.txt'), validFiles().verdict);
      writeFileSync(join(mixedDir, 'assertions.json'), validFiles().assertions);
      writeFileSync(
        join(mixedDir, 'boundary.json'),
        JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
      );
      writeFileSync(join(mixedDir, 'evidence', '01-ab-cells.png'), 'png');
      const mixedCtx = join(
        mixedClone,
        'tmp',
        'verify-context',
        'pr17185.json',
      );
      writeFileSync(mixedCtx, ctxText);
      const mixedRec = join(mixedClone, 'forged-rec.json');
      writeFileSync(mixedRec, boundRecText);

      const flippedCtx = mixedCtx.replace('MixedCaseClone', 'mixedcaseclone');
      const flippedRec = mixedRec.replace('MixedCaseClone', 'mixedcaseclone');
      const caseCtxRes = run([
        '--context',
        flippedCtx,
        '--context-sha256',
        ctxSha,
        '--execution-record',
        hostRec,
        '--execution-record-sha256',
        boundRecSha,
        mixedDir,
      ]);
      expect(caseCtxRes.status).toBe(1);
      expect(caseCtxRes.stderr).toMatch(/must not point inside/);

      const caseRecRes = run([
        '--context',
        hostCtx,
        '--context-sha256',
        ctxSha,
        '--execution-record',
        flippedRec,
        '--execution-record-sha256',
        boundRecSha,
        mixedDir,
      ]);
      expect(caseRecRes.status).toBe(1);
      expect(caseRecRes.stderr).toMatch(/must not point inside/);

      // Uppercase TMP on a symlinked <clone>/tmp -> <external-box> still encloses clone.
      const upperTmpRes = run([
        '--context',
        cloneRootCtx,
        '--context-sha256',
        ctxSha,
        '--execution-record',
        hostRec,
        '--execution-record-sha256',
        boundRecSha,
        join(symlinkedClone, 'TMP', basename(symRoundDir)),
      ]);
      expect(upperTmpRes.status).toBe(1);
      expect(upperTmpRes.stderr).toMatch(/must not point inside/);
    }

    // 8o. Trailing "/.", intermediate "sub/..", and "/evidence/.." cannot evade
    // tmp-container trust root derivation on a symlinked <clone>/tmp.
    mkdirSync(join(externalArtifacts, 'sub'), { recursive: true });
    for (const [label, trickyDir] of [
      ['trailing dot', `${symRoundDir}/.`],
      [
        'intermediate sub/..',
        join(symlinkedClone, 'tmp', 'sub', '..', basename(symRoundDir)),
      ],
      ['trailing evidence/..', `${symRoundDir}/evidence/..`],
      ['nested alias trailing dot', `${nestedRoundDir}/.`],
    ]) {
      const res = run([
        '--context',
        cloneRootCtx,
        '--context-sha256',
        ctxSha,
        '--execution-record',
        hostRec,
        '--execution-record-sha256',
        boundRecSha,
        trickyDir,
      ]);
      expect(res.status, `${label}: ${res.stdout}${res.stderr}`).toBe(1);
      expect(res.stderr, label).toMatch(/must not point inside/);
    }

    // 8p. Legitimate cross-depth symlink/.. path resolves consistently under OS
    // semantics without lexical path.join/resolve split-brain.
    const deepBase = join(base, 'deep-tree');
    const deepSub = join(deepBase, 'sub');
    const deepRealRound = join(
      deepBase,
      'real',
      'pr17185-verify-20261124-033000',
    );
    mkdirSync(deepSub, { recursive: true });
    mkdirSync(join(deepRealRound, 'evidence'), { recursive: true });
    writeFileSync(join(deepRealRound, 'report.md'), validFiles().report);
    writeFileSync(join(deepRealRound, 'verdict.txt'), validFiles().verdict);
    writeFileSync(
      join(deepRealRound, 'assertions.json'),
      validFiles().assertions,
    );
    writeFileSync(
      join(deepRealRound, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );
    writeFileSync(join(deepRealRound, 'evidence', '01-ab-cells.png'), 'png');
    const crossLink = join(base, 'cross-depth-link');
    symlinkSync(deepSub, crossLink);
    const crossDepthRes = run([
      '--context',
      hostCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      ...rev.reviewArgs,
      `${crossLink}/../real/${basename(deepRealRound)}`,
    ]);
    expect(
      crossDepthRes.status,
      crossDepthRes.stdout + crossDepthRes.stderr,
    ).toBe(0);

    // 8q. Host executionApproval also contradicts microvm and provider-vm modes.
    for (const [label, boundary] of [
      ['microvm', { mode: 'microvm', backend: 'firecracker' }],
      ['provider-vm', { mode: 'vm', backend: 'provider-vm' }],
    ]) {
      expect(
        executionApprovalErrors(
          JSON.stringify(boundary),
          {
            headRefOid: HEAD,
            executionApproval: {
              mode: 'waived',
              source: 'local-trust',
              basis: 'own-pr',
              by: 'wenshao',
              permission: 'admin',
              head: HEAD,
              round: 1,
              reason: 'host round',
            },
          },
          { contextProvided: true, contextDigestVerified: true },
        ).join('\n'),
        label,
      ).toMatch(/contradicts boundary\.json mode/);
    }

    // 8r. Leaf-symlink round directory cannot bypass realArtifactDirectory via
    // trailing "/." or "/evidence/..", and a <clone>/tmp/<symlink-round> or
    // nested <clone>/tmp/sub/<round> or <clone>/tmp/link/../<round> still
    // encloses the clone root for --context and --execution-record.
    const leafAlias = join(base, 'pr99-verify-20261124-033500');
    symlinkSync(deepRealRound, leafAlias);
    for (const [label, candidateDir] of [
      ['leaf symlink + /.', `${leafAlias}/.`],
      ['leaf symlink + /evidence/..', `${leafAlias}/evidence/..`],
    ]) {
      const res = run([
        '--context',
        hostCtx,
        '--context-sha256',
        ctxSha,
        '--execution-record',
        hostRec,
        '--execution-record-sha256',
        boundRecSha,
        candidateDir,
      ]);
      expect(res.status, `${label}: ${res.stdout}${res.stderr}`).toBe(1);
      expect(res.stdout, label).toMatch(/must be a real directory/);
    }

    const deepClone = join(base, 'deep-clone');
    const deepSubRound = join(
      deepClone,
      'tmp',
      'sub',
      'pr17185-verify-20261124-034000',
    );
    mkdirSync(join(deepSubRound, 'evidence'), { recursive: true });
    writeFileSync(join(deepSubRound, 'report.md'), validFiles().report);
    writeFileSync(join(deepSubRound, 'verdict.txt'), validFiles().verdict);
    writeFileSync(
      join(deepSubRound, 'assertions.json'),
      validFiles().assertions,
    );
    writeFileSync(
      join(deepSubRound, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );
    writeFileSync(join(deepSubRound, 'evidence', '01-ab-cells.png'), 'png');
    const deepCloneCtx = join(deepClone, 'forged-ctx.json');
    writeFileSync(deepCloneCtx, ctxText);
    const deepSubRes = run([
      '--context',
      deepCloneCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      deepSubRound,
    ]);
    expect(deepSubRes.status).toBe(1);
    expect(deepSubRes.stderr).toMatch(/must not point inside/);

    // <clone>/tmp/<symlink-round> -> <external-round> even with head-only ctx
    const symChildClone = join(base, 'sym-child-clone');
    mkdirSync(join(symChildClone, 'tmp'), { recursive: true });
    const symChildLink = join(
      symChildClone,
      'tmp',
      'pr17185-verify-20261124-034500',
    );
    symlinkSync(deepRealRound, symChildLink);
    const symChildHeadOnlyCtx = join(symChildClone, 'head-only.json');
    writeFileSync(symChildHeadOnlyCtx, JSON.stringify({ headRefOid: HEAD }));
    const symChildRes = run(['--context', symChildHeadOnlyCtx, symChildLink]);
    expect(symChildRes.status).toBe(1);
    expect(symChildRes.stderr).toMatch(/must not point inside/);

    // <clone>/tmp/link/../pr17185-verify-... where link -> <clone>/other/sub
    const splitClone = join(base, 'split-clone');
    const splitTarget = join(
      splitClone,
      'other',
      'pr17185-verify-20261124-035000',
    );
    mkdirSync(join(splitClone, 'tmp'), { recursive: true });
    mkdirSync(join(splitClone, 'other', 'sub'), { recursive: true });
    mkdirSync(join(splitTarget, 'evidence'), { recursive: true });
    writeFileSync(join(splitTarget, 'report.md'), validFiles().report);
    writeFileSync(join(splitTarget, 'verdict.txt'), validFiles().verdict);
    writeFileSync(
      join(splitTarget, 'assertions.json'),
      validFiles().assertions,
    );
    writeFileSync(
      join(splitTarget, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );
    writeFileSync(join(splitTarget, 'evidence', '01-ab-cells.png'), 'png');
    symlinkSync(
      join(splitClone, 'other', 'sub'),
      join(splitClone, 'tmp', 'link'),
    );
    const splitCloneCtx = join(splitClone, 'forged-ctx.json');
    writeFileSync(splitCloneCtx, ctxText);
    const splitRes = run([
      '--context',
      splitCloneCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      `${join(splitClone, 'tmp', 'link')}/../${basename(splitTarget)}`,
    ]);
    expect(splitRes.status).toBe(1);
    expect(splitRes.stderr).toMatch(/must not point inside/);

    // 8s. Host --context with executionApproval refuses missing boundary.json
    // even when boundaryText is empty/null.
    expect(
      executionApprovalErrors(
        null,
        {
          headRefOid: HEAD,
          executionApproval: {
            mode: 'waived',
            source: 'local-trust',
            basis: 'own-pr',
            by: 'wenshao',
            permission: 'admin',
            head: HEAD,
            round: 1,
            reason: 'host round',
          },
        },
        { contextProvided: true, contextDigestVerified: true },
      ).join('\n'),
    ).toMatch(/boundary\.json is missing or empty/);

    // 8t. Parent-level symlink inside <clone>/tmp (<clone>/tmp/sub-link/pr*),
    // evidence-symlink/.. alias, and <clone>/tmp/pr* -> plain-dir all fail closed.
    const r7Clone = join(base, 'r7-clone');
    mkdirSync(join(r7Clone, 'tmp'), { recursive: true });
    symlinkSync(dirname(deepRealRound), join(r7Clone, 'tmp', 'sub-link'));
    const r7CloneCtx = join(r7Clone, 'forged-ctx.json');
    writeFileSync(r7CloneCtx, ctxText);
    const r7SubLinkRes = run([
      '--context',
      r7CloneCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      join(r7Clone, 'tmp', 'sub-link', basename(deepRealRound)),
    ]);
    expect(r7SubLinkRes.status).toBe(1);
    expect(r7SubLinkRes.stderr).toMatch(/must not point inside/);

    const evAlias = join(base, 'pr99-verify-ev-fake');
    symlinkSync(join(deepRealRound, 'evidence'), evAlias);
    const r7EvAliasRes = run([
      '--context',
      hostCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      `${evAlias}/..`,
    ]);
    expect(r7EvAliasRes.status).toBe(1);
    expect(r7EvAliasRes.stdout).toMatch(/must be a real directory/);

    const plainTarget = join(base, 'plain-round-target');
    mkdirSync(join(plainTarget, 'evidence'), { recursive: true });
    writeFileSync(join(plainTarget, 'report.md'), validFiles().report);
    writeFileSync(join(plainTarget, 'verdict.txt'), validFiles().verdict);
    writeFileSync(
      join(plainTarget, 'assertions.json'),
      validFiles().assertions,
    );
    writeFileSync(
      join(plainTarget, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );
    writeFileSync(join(plainTarget, 'evidence', '01-ab-cells.png'), 'png');
    const toPlainLink = join(r7Clone, 'tmp', 'pr17185-verify-20261124-035500');
    symlinkSync(plainTarget, toPlainLink);
    const r7NoCoordCtx = join(r7Clone, 'head-only.json');
    writeFileSync(r7NoCoordCtx, JSON.stringify({ headRefOid: HEAD }));
    const r7ToPlainRes = run(['--context', r7NoCoordCtx, toPlainLink]);
    expect(r7ToPlainRes.status).toBe(1);
    expect(r7ToPlainRes.stderr).toMatch(/must not point inside/);

    // 8u. Outer ancestor directories named "tmp" (e.g. .qwen/tmp/<worktree>/tmp/pr*)
    // do not poison trust roots for host snapshots outside the inner worktree.
    const outerWrap = join(base, 'outer-qwen');
    const nestedWtRound = join(
      outerWrap,
      'tmp',
      'wt',
      'tmp',
      'pr17185-verify-20261124-035600',
    );
    mkdirSync(join(nestedWtRound, 'evidence'), { recursive: true });
    writeFileSync(join(nestedWtRound, 'report.md'), validFiles().report);
    writeFileSync(join(nestedWtRound, 'verdict.txt'), validFiles().verdict);
    writeFileSync(
      join(nestedWtRound, 'assertions.json'),
      validFiles().assertions,
    );
    writeFileSync(
      join(nestedWtRound, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );
    writeFileSync(join(nestedWtRound, 'evidence', '01-ab-cells.png'), 'png');
    const outerHostCtx = join(outerWrap, 'host-ctx.json');
    writeFileSync(outerHostCtx, ctxText);
    const outerHostRes = run([
      '--context',
      outerHostCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      ...rev.reviewArgs,
      nestedWtRound,
    ]);
    expect(outerHostRes.status, outerHostRes.stdout + outerHostRes.stderr).toBe(
      0,
    );

    // 8v. Even with publisherOwnsBoundary ($QWEN_VERIFY_CONTEXT), supplying a
    // host --execution-record does not excuse a missing boundary.json.
    const missingBoundaryWithExec = checkArtifacts({
      files: validFiles({ boundary: null, boundaryGate: null }),
      evidence: ['01-ab-cells.png'],
      expectedHead: HEAD,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
      publisherOwnsBoundary: true,
      executionRecordText: boundRecText,
      executionRecordSha256: boundRecSha,
      expectedContextSha256: ctxSha,
    });
    expect(missingBoundaryWithExec.errors.join('\n')).toMatch(
      /boundary\.json is missing/,
    );

    // 8w. A symlink target containing its own "tmp" segment (<clone>/tmp[/link]
    // -> <outside>/fake/tmp) or a trailing "<round>/tmp/.." detour inside the
    // PR-writable artifact dir cannot evict the source PR clone's <clone>/tmp.
    const fakeOutsideTmp = join(base, 'outside-fake', 'tmp');
    const fakeOutsideRound = join(
      fakeOutsideTmp,
      'pr17185-verify-20261124-040000',
    );
    mkdirSync(join(fakeOutsideRound, 'evidence'), { recursive: true });
    writeFileSync(join(fakeOutsideRound, 'report.md'), validFiles().report);
    writeFileSync(join(fakeOutsideRound, 'verdict.txt'), validFiles().verdict);
    writeFileSync(
      join(fakeOutsideRound, 'assertions.json'),
      validFiles().assertions,
    );
    writeFileSync(
      join(fakeOutsideRound, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );
    writeFileSync(join(fakeOutsideRound, 'evidence', '01-ab-cells.png'), 'png');

    const r8CloneA = join(base, 'r8-clone-a');
    mkdirSync(r8CloneA, { recursive: true });
    symlinkSync(fakeOutsideTmp, join(r8CloneA, 'tmp'));
    const r8CloneACtx = join(r8CloneA, 'forged-ctx.json');
    writeFileSync(r8CloneACtx, ctxText);
    const r8aRes = run([
      '--context',
      r8CloneACtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      join(r8CloneA, 'tmp', basename(fakeOutsideRound)),
    ]);
    expect(r8aRes.status).toBe(1);
    expect(r8aRes.stderr).toMatch(/must not point inside/);

    const r8CloneB = join(base, 'r8-clone-b');
    mkdirSync(join(r8CloneB, 'tmp'), { recursive: true });
    symlinkSync(fakeOutsideTmp, join(r8CloneB, 'tmp', 'link'));
    const r8CloneBCtx = join(r8CloneB, 'forged-ctx.json');
    writeFileSync(r8CloneBCtx, ctxText);
    const r8CloneBRec = join(r8CloneB, 'forged-rec.json');
    writeFileSync(r8CloneBRec, boundRecText);
    for (const [label, args] of [
      [
        'symlink target tmp + in-clone context',
        [
          '--context',
          r8CloneBCtx,
          '--context-sha256',
          ctxSha,
          '--execution-record',
          hostRec,
          '--execution-record-sha256',
          boundRecSha,
          join(r8CloneB, 'tmp', 'link', basename(fakeOutsideRound)),
        ],
      ],
      [
        'symlink target tmp + in-clone execution-record',
        [
          '--context',
          hostCtx,
          '--context-sha256',
          ctxSha,
          '--execution-record',
          r8CloneBRec,
          '--execution-record-sha256',
          boundRecSha,
          join(r8CloneB, 'tmp', 'link', basename(fakeOutsideRound)),
        ],
      ],
    ]) {
      const res = run(args);
      expect(res.status, `${label}: ${res.stdout}${res.stderr}`).toBe(1);
      expect(res.stderr, label).toMatch(/must not point inside/);
    }

    // Trailing "/tmp/.." inside the PR-writable round dir cannot evict <clone>/tmp.
    mkdirSync(join(symRoundDir, 'tmp'), { recursive: true });
    const r8cRes = run([
      '--context',
      cloneRootCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      `${symRoundDir}/tmp/..`,
    ]);
    expect(r8cRes.status).toBe(1);
    expect(r8cRes.stderr).toMatch(/must not point inside/);

    // 8x. On macOS, the canonicalized /private/tmp/pr* spelling triggers the
    // same root-level tmp/ refusal as /tmp/pr* even for host contexts outside
    // /private.
    if (process.platform === 'darwin' && existsSync('/private/tmp')) {
      const privRound = join(
        '/private/tmp',
        `pr17185-verify-20261124-r8-${process.pid}`,
      );
      try {
        mkdirSync(join(privRound, 'evidence'), { recursive: true });
        writeFileSync(join(privRound, 'report.md'), validFiles().report);
        writeFileSync(join(privRound, 'verdict.txt'), validFiles().verdict);
        writeFileSync(
          join(privRound, 'assertions.json'),
          validFiles().assertions,
        );
        writeFileSync(
          join(privRound, 'boundary.json'),
          JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
        );
        writeFileSync(join(privRound, 'evidence', '01-ab-cells.png'), 'png');
        const privRes = run([
          '--context',
          hostCtx,
          '--context-sha256',
          ctxSha,
          '--execution-record',
          hostRec,
          '--execution-record-sha256',
          boundRecSha,
          privRound,
        ]);
        expect(privRes.status).toBe(1);
        expect(privRes.stderr).toMatch(/contains every path/);
      } finally {
        rmSync(privRound, { recursive: true, force: true });
      }
    }

    // 8y. Dead-end decoy/tmp/.. (both before a symlink hop and without symlinks),
    // <clone>/tmp -> /tmp, and <clone>/tmp -> canonicalDir(/sub) still enclose
    // the source PR clone root.
    const r9Clone = join(base, 'r9-clone');
    mkdirSync(join(r9Clone, 'tmp', 'decoy', 'tmp'), { recursive: true });
    symlinkSync(dirname(deepRealRound), join(r9Clone, 'tmp', 'decoy', 'link'));
    const r9CloneCtx = join(r9Clone, 'forged-ctx.json');
    writeFileSync(r9CloneCtx, ctxText);
    const r9CloneRec = join(r9Clone, 'forged-rec.json');
    writeFileSync(r9CloneRec, boundRecText);
    for (const [label, args] of [
      [
        'decoy/tmp/.. before symlink + in-clone context',
        [
          '--context',
          r9CloneCtx,
          '--context-sha256',
          ctxSha,
          '--execution-record',
          hostRec,
          '--execution-record-sha256',
          boundRecSha,
          `${join(r9Clone, 'tmp', 'decoy', 'tmp')}/../link/${basename(deepRealRound)}`,
        ],
      ],
      [
        'decoy/tmp/.. before symlink + in-clone execution-record',
        [
          '--context',
          hostCtx,
          '--context-sha256',
          ctxSha,
          '--execution-record',
          r9CloneRec,
          '--execution-record-sha256',
          boundRecSha,
          `${join(r9Clone, 'tmp', 'decoy', 'tmp')}/../link/${basename(deepRealRound)}`,
        ],
      ],
    ]) {
      const res = run(args);
      expect(res.status, `${label}: ${res.stdout}${res.stderr}`).toBe(1);
      expect(res.stderr, label).toMatch(/must not point inside/);
    }

    // Zero-symlink <clone>/tmp/../decoy/tmp/../pr* still encloses <clone>.
    const r9NoSymClone = join(base, 'r9-nosym-clone');
    const r9NoSymRound = join(
      r9NoSymClone,
      'decoy',
      'pr17185-verify-20261124-041000',
    );
    mkdirSync(join(r9NoSymClone, 'tmp'), { recursive: true });
    mkdirSync(join(r9NoSymClone, 'decoy', 'tmp'), { recursive: true });
    mkdirSync(join(r9NoSymRound, 'evidence'), { recursive: true });
    writeFileSync(join(r9NoSymRound, 'report.md'), validFiles().report);
    writeFileSync(join(r9NoSymRound, 'verdict.txt'), validFiles().verdict);
    writeFileSync(
      join(r9NoSymRound, 'assertions.json'),
      validFiles().assertions,
    );
    writeFileSync(
      join(r9NoSymRound, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );
    writeFileSync(join(r9NoSymRound, 'evidence', '01-ab-cells.png'), 'png');
    const r9NoSymCtx = join(r9NoSymClone, 'forged-ctx.json');
    writeFileSync(r9NoSymCtx, ctxText);
    const r9NoSymRes = run([
      '--context',
      r9NoSymCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      `${join(r9NoSymClone, 'tmp')}/../decoy/tmp/../${basename(r9NoSymRound)}`,
    ]);
    expect(r9NoSymRes.status).toBe(1);
    expect(r9NoSymRes.stderr).toMatch(/must not point inside/);

    // <clone>/tmp -> <outside>/pr* (head-only context without coordinates)
    const r9DirectTmpClone = join(base, 'r9-direct-tmp-clone');
    mkdirSync(r9DirectTmpClone, { recursive: true });
    symlinkSync(deepRealRound, join(r9DirectTmpClone, 'tmp'));
    const r9DirectHeadCtx = join(r9DirectTmpClone, 'head-only.json');
    writeFileSync(r9DirectHeadCtx, JSON.stringify({ headRefOid: HEAD }));
    const r9DirectRes = run([
      '--context',
      r9DirectHeadCtx,
      join(r9DirectTmpClone, 'tmp'),
    ]);
    expect(r9DirectRes.status).toBe(1);
    expect(r9DirectRes.stderr).toMatch(/must not point inside/);

    // <clone>/tmp -> /tmp hosting /tmp/<subwork>/pr* still encloses <clone>.
    if (existsSync('/tmp')) {
      const r9SysSub = join('/tmp', `r9-syssub-${process.pid}`);
      const r9SysRound = join(r9SysSub, 'pr17185-verify-20261124-041500');
      const r9SysClone = join(base, 'r9-sys-clone');
      try {
        mkdirSync(join(r9SysRound, 'evidence'), { recursive: true });
        writeFileSync(join(r9SysRound, 'report.md'), validFiles().report);
        writeFileSync(join(r9SysRound, 'verdict.txt'), validFiles().verdict);
        writeFileSync(
          join(r9SysRound, 'assertions.json'),
          validFiles().assertions,
        );
        writeFileSync(
          join(r9SysRound, 'boundary.json'),
          JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
        );
        writeFileSync(join(r9SysRound, 'evidence', '01-ab-cells.png'), 'png');
        mkdirSync(r9SysClone, { recursive: true });
        symlinkSync('/tmp', join(r9SysClone, 'tmp'));
        const r9SysCloneCtx = join(r9SysClone, 'forged-ctx.json');
        writeFileSync(r9SysCloneCtx, ctxText);
        const r9SysRes = run([
          '--context',
          r9SysCloneCtx,
          '--context-sha256',
          ctxSha,
          '--execution-record',
          hostRec,
          '--execution-record-sha256',
          boundRecSha,
          join(r9SysClone, 'tmp', basename(r9SysSub), basename(r9SysRound)),
        ]);
        expect(r9SysRes.status).toBe(1);
        expect(r9SysRes.stderr).toMatch(/must not point inside/);
      } finally {
        rmSync(r9SysSub, { recursive: true, force: true });
      }
    }

    // 8z. Zero-symlink "<clone>/tmp/pr*/.." landing on <clone>/tmp itself
    // still encloses <clone>, and uppercase PR<N>-verify-* cannot evade
    // cross-PR or clone trust-root checks on case-insensitive filesystems.
    const r10Clone = join(base, 'r10-tmpself-clone');
    const r10Tmp = join(r10Clone, 'tmp');
    const r10Child = join(r10Tmp, 'pr17185-verify-20261124-042000');
    mkdirSync(join(r10Tmp, 'evidence'), { recursive: true });
    mkdirSync(r10Child, { recursive: true });
    writeFileSync(join(r10Tmp, 'report.md'), validFiles().report);
    writeFileSync(join(r10Tmp, 'verdict.txt'), validFiles().verdict);
    writeFileSync(join(r10Tmp, 'assertions.json'), validFiles().assertions);
    writeFileSync(
      join(r10Tmp, 'boundary.json'),
      JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
    );
    writeFileSync(join(r10Tmp, 'evidence', '01-ab-cells.png'), 'png');
    const r10CloneCtx = join(r10Clone, 'forged-ctx.json');
    writeFileSync(r10CloneCtx, ctxText);
    const r10SelfRes = run([
      '--context',
      r10CloneCtx,
      '--context-sha256',
      ctxSha,
      '--execution-record',
      hostRec,
      '--execution-record-sha256',
      boundRecSha,
      `${r10Child}/..`,
    ]);
    expect(r10SelfRes.status).toBe(1);
    expect(r10SelfRes.stderr).toMatch(/must not point inside/);

    if (process.platform === 'darwin' || process.platform === 'win32') {
      const upperRound = join(
        r10Clone,
        'tmp',
        'PR99999-verify-20261124-042500',
      );
      mkdirSync(join(upperRound, 'evidence'), { recursive: true });
      writeFileSync(join(upperRound, 'report.md'), validFiles().report);
      writeFileSync(join(upperRound, 'verdict.txt'), validFiles().verdict);
      writeFileSync(
        join(upperRound, 'assertions.json'),
        validFiles().assertions,
      );
      writeFileSync(
        join(upperRound, 'boundary.json'),
        JSON.stringify(makeMicrovmBoundary(boundRec, boundRecText)),
      );
      writeFileSync(join(upperRound, 'evidence', '01-ab-cells.png'), 'png');
      const upperCrossPrRes = run([
        '--context',
        hostCtx,
        '--context-sha256',
        ctxSha,
        '--execution-record',
        hostRec,
        '--execution-record-sha256',
        boundRecSha,
        upperRound,
      ]);
      expect(upperCrossPrRes.status).toBe(1);
      expect(upperCrossPrRes.stdout).toMatch(/names PR 99999/);

      const upperTrustRes = run([
        '--context',
        r10CloneCtx,
        '--context-sha256',
        ctxSha,
        '--execution-record',
        hostRec,
        '--execution-record-sha256',
        boundRecSha,
        upperRound,
      ]);
      expect(upperTrustRes.status).toBe(1);
      expect(upperTrustRes.stderr).toMatch(/must not point inside/);
    }
  });

  describe('POSIX backslash artifact path resolution (R7-1)', () => {
    const runCheck = (args) =>
      spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

    function makeBackslashFixture() {
      const baseDir = mkdtempSync(join(tmpdir(), 'verify-pr-check-r71-'));
      const files = validFiles();
      const reportMd = [
        `findings — verified head \`${HEAD}\` on local-trust host round.`,
        '',
        '## Findings',
        '- Synthetic POSIX backslash-ancestor witness.',
        '',
        '## Not covered',
        '- Container lane.',
        '',
        '## Methodology',
        '**Boundary.** Waived host execution disclosed per policy.',
        '',
      ].join('\n');
      const approval = localTrustApproval({
        by: 'octocat',
        reason: 'R7-1 POSIX backslash path test',
      });
      const boundaryRaw = JSON.stringify(approval);
      const artifactCtxRaw = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 123,
        headRefOid: HEAD,
      });
      const hostCtxPath = join(baseDir, 'host-context.json');
      const hostCtxRaw = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 123,
        headRefOid: HEAD,
        baseRefOid: 'b'.repeat(40),
        author: { login: 'octocat' },
        isCrossRepository: false,
        executionApproval: approval,
      });
      writeFileSync(hostCtxPath, hostCtxRaw);
      const ctxSha = createHash('sha256').update(hostCtxRaw).digest('hex');
      const populateRound = (roundDir) => {
        mkdirSync(join(roundDir, 'evidence'), { recursive: true });
        writeFileSync(join(roundDir, 'report.md'), reportMd);
        writeFileSync(join(roundDir, 'verdict.txt'), 'findings\n');
        writeFileSync(join(roundDir, 'assertions.json'), files.assertions);
        writeFileSync(join(roundDir, 'boundary.json'), boundaryRaw);
        writeFileSync(join(roundDir, 'context.json'), artifactCtxRaw);
        writeFileSync(join(roundDir, 'evidence', '01-ab-cells.png'), 'png');
      };
      return { baseDir, hostCtxPath, hostCtxRaw, ctxSha, populateRound };
    }

    it.skipIf(process.platform === 'win32')(
      'accepts artifact paths under a POSIX ancestor containing a backslash',
      () => {
        const { baseDir, hostCtxPath, ctxSha, populateRound } =
          makeBackslashFixture();
        try {
          const roundDir = join(
            baseDir,
            'a\\b',
            'tmp',
            'pr123-verify-20261127-010000',
          );
          populateRound(roundDir);
          const res = runCheck([
            '--context',
            hostCtxPath,
            '--context-sha256',
            ctxSha,
            roundDir,
          ]);
          expect(res.stderr).not.toMatch(
            /could not resolve artifact directory/,
          );
          expect(res.status).toBe(0);
        } finally {
          rmSync(baseDir, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      'still refuses a --context planted inside a POSIX backslash clone root',
      () => {
        const { baseDir, hostCtxRaw, ctxSha, populateRound } =
          makeBackslashFixture();
        try {
          const cloneWithBs = join(baseDir, 'a\\b');
          const roundDir = join(
            cloneWithBs,
            'tmp',
            'pr123-verify-20261127-010000',
          );
          populateRound(roundDir);
          const inCloneCtx = join(cloneWithBs, 'planted-context.json');
          writeFileSync(inCloneCtx, hostCtxRaw);
          const plantedRes = runCheck([
            '--context',
            inCloneCtx,
            '--context-sha256',
            ctxSha,
            roundDir,
          ]);
          expect(plantedRes.status).toBe(1);
          expect(plantedRes.stderr).toMatch(/must not point inside/);
        } finally {
          rmSync(baseDir, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      'preserves a trailing backslash on a POSIX artifact leaf directory',
      () => {
        const { baseDir, hostCtxPath, ctxSha, populateRound } =
          makeBackslashFixture();
        try {
          const trailingBsRound = join(
            baseDir,
            'trail-clone',
            'tmp',
            'pr123-verify-20261127-010001\\',
          );
          populateRound(trailingBsRound);
          const trailingRes = runCheck([
            '--context',
            hostCtxPath,
            '--context-sha256',
            ctxSha,
            trailingBsRound,
          ]);
          expect(trailingRes.stderr).not.toMatch(
            /could not resolve artifact directory/,
          );
          expect(trailingRes.status).toBe(0);
        } finally {
          rmSync(baseDir, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      'resolves a POSIX ancestor ending with backslash and relative symlink target containing backslash',
      () => {
        const { baseDir, hostCtxPath, ctxSha, populateRound } =
          makeBackslashFixture();
        try {
          const ancEndRound = join(
            baseDir,
            'anc\\',
            'tmp',
            'pr123-verify-20261127-010002',
          );
          populateRound(ancEndRound);
          const ancEndRes = runCheck([
            '--context',
            hostCtxPath,
            '--context-sha256',
            ctxSha,
            ancEndRound,
          ]);
          expect(ancEndRes.stderr).not.toMatch(
            /could not resolve artifact directory/,
          );
          expect(ancEndRes.status).toBe(0);

          const symClone = join(baseDir, 'sym-holder');
          mkdirSync(symClone, { recursive: true });
          symlinkSync('../anc\\/tmp', join(symClone, 'tmp'));
          const symRes = runCheck([
            '--context',
            hostCtxPath,
            '--context-sha256',
            ctxSha,
            join(symClone, 'tmp', 'pr123-verify-20261127-010002'),
          ]);
          expect(symRes.stderr).not.toMatch(
            /could not resolve artifact directory/,
          );
          expect(symRes.status).toBe(0);
        } finally {
          rmSync(baseDir, { recursive: true, force: true });
        }
      },
    );
  });
});

describe('checkGuardVerdict and --guard / --require-guard gate', () => {
  const NOW_MS = Date.parse('2026-11-27T12:41:00.000Z');
  const COORDS = { owner: 'QwenLM', repo: 'qwen-code', number: 18494 };

  function validVerdict(overrides = {}) {
    return {
      schema: GUARD_VERDICT_SCHEMA,
      clean: true,
      repo: 'QwenLM/qwen-code',
      pr: 18494,
      startHeadRefOid: HEAD,
      nowHeadRefOid: HEAD,
      startState: 'OPEN',
      nowState: 'OPEN',
      startCapturedAt: '2026-11-27T12:16:38.000Z',
      nowCapturedAt: '2026-11-27T12:40:00.000Z',
      comparedAt: '2026-11-27T12:40:02.000Z',
      reasons: [],
      ...overrides,
    };
  }

  it('accepts a clean, fresh, matching OPEN guard verdict', () => {
    const errors = checkGuardVerdict(JSON.stringify(validVerdict()), {
      expectedHead: HEAD,
      coordinates: COORDS,
      maxAgeSec: DEFAULT_GUARD_MAX_AGE_SEC,
      nowMs: NOW_MS,
    });
    expect(errors).toEqual([]);
  });

  it('rejects dirty, malformed, wrong-schema, wrong-PR, wrong-head, and non-OPEN verdicts', () => {
    expect(checkGuardVerdict('{not-json', { nowMs: NOW_MS })[0]).toMatch(
      /not valid JSON/,
    );
    expect(
      checkGuardVerdict(JSON.stringify(validVerdict({ schema: 'v0' })), {
        nowMs: NOW_MS,
      }).join('\n'),
    ).toMatch(/schema must be/);

    const dirtyErrors = checkGuardVerdict(
      JSON.stringify(
        validVerdict({
          clean: false,
          reasons: ['issueComments: 7218091603 is new'],
        }),
      ),
      { expectedHead: HEAD, coordinates: COORDS, nowMs: NOW_MS },
    );
    expect(dirtyErrors.join('\n')).toMatch(
      /--guard verdict is dirty: issueComments: 7218091603 is new/,
    );

    // Hand-editing clean=true while leaving dirty reasons fails closed.
    expect(
      checkGuardVerdict(
        JSON.stringify(validVerdict({ clean: true, reasons: ['leftover'] })),
        { nowMs: NOW_MS },
      ).join('\n'),
    ).toMatch(/claims clean=true but still lists 1 dirty reason/);

    // Different PR or repo cannot be replayed.
    expect(
      checkGuardVerdict(JSON.stringify(validVerdict({ pr: 99999 })), {
        coordinates: COORDS,
        nowMs: NOW_MS,
      }).join('\n'),
    ).toMatch(/targets QwenLM\/qwen-code#99999, not QwenLM\/qwen-code#18494/);

    // Head moved or mismatched verified head.
    const movedHead = 'c'.repeat(40);
    expect(
      checkGuardVerdict(
        JSON.stringify(validVerdict({ nowHeadRefOid: movedHead })),
        { expectedHead: HEAD, nowMs: NOW_MS },
      ).join('\n'),
    ).toMatch(/head moved/);
    expect(
      checkGuardVerdict(
        JSON.stringify(
          validVerdict({
            startHeadRefOid: movedHead,
            nowHeadRefOid: movedHead,
          }),
        ),
        { expectedHead: HEAD, nowMs: NOW_MS },
      ).join('\n'),
    ).toMatch(/does not match verified head/);

    // Non-OPEN state (merged or closed mid-round) refuses publication even if
    // both snapshots saw the same non-OPEN state.
    expect(
      checkGuardVerdict(
        JSON.stringify(
          validVerdict({ startState: 'MERGED', nowState: 'MERGED' }),
        ),
        { nowMs: NOW_MS },
      ).join('\n'),
    ).toMatch(/requires an OPEN PR/);
  });

  it('enforces capture freshness on nowCapturedAt, monotonic order, and future clock skew', () => {
    // Re-running --compare just now against a 30-minute-old --now snapshot
    // must still fail: freshness is anchored on nowCapturedAt, not only comparedAt.
    const staleNow = checkGuardVerdict(
      JSON.stringify(
        validVerdict({
          nowCapturedAt: '2026-11-27T12:10:00.000Z',
          comparedAt: '2026-11-27T12:40:50.000Z',
        }),
      ),
      { maxAgeSec: 600, nowMs: NOW_MS },
    );
    expect(staleNow.join('\n')).toMatch(/nowCapturedAt is stale/);

    // Inverted timestamps fail closed.
    const inverted = checkGuardVerdict(
      JSON.stringify(
        validVerdict({
          startCapturedAt: '2026-11-27T12:40:30.000Z',
          nowCapturedAt: '2026-11-27T12:40:00.000Z',
        }),
      ),
      { nowMs: NOW_MS },
    );
    expect(inverted.join('\n')).toMatch(/precedes startCapturedAt/);

    // Legacy snapshot without capturedAt fails closed.
    const missingTs = checkGuardVerdict(
      JSON.stringify(validVerdict({ nowCapturedAt: null })),
      { nowMs: NOW_MS },
    );
    expect(missingTs.join('\n')).toMatch(/requires valid UTC ISO-8601/);

    // Future-dated verdict beyond 60s skew is refused.
    const futureTs = checkGuardVerdict(
      JSON.stringify(
        validVerdict({
          nowCapturedAt: '2026-11-27T12:45:00.000Z',
          comparedAt: '2026-11-27T12:45:01.000Z',
        }),
      ),
      { nowMs: NOW_MS },
    );
    expect(futureTs.join('\n')).toMatch(/future timestamp/);

    // Calendar rollover dates (e.g. Feb 31 -> Mar 3 in V8) fail closed.
    const rolloverTs = checkGuardVerdict(
      JSON.stringify(
        validVerdict({
          nowCapturedAt: '2026-02-31T12:40:00.000Z',
          comparedAt: '2026-02-31T12:40:02.000Z',
        }),
      ),
      { nowMs: Date.parse('2026-03-03T12:41:00.000Z') },
    );
    expect(rolloverTs.join('\n')).toMatch(/requires valid UTC ISO-8601/);
  });

  it.skipIf(process.platform === 'win32')(
    'chains verify-pr-guard --compare --out into verify-pr-check --require-guard end to end and blocks tampering, staleness, and planted files',
    () => {
      const baseDir = mkdtempSync(join(tmpdir(), 'verify-pr-check-guard-'));
      try {
        const cloneDir = join(baseDir, 'pr-clone');
        const roundDir = join(
          cloneDir,
          'tmp',
          'pr18494-verify-20261127-124000',
        );
        const hostDir = join(baseDir, 'host-cache');
        mkdirSync(join(roundDir, 'evidence'), { recursive: true });
        mkdirSync(join(roundDir, 'logs'), { recursive: true });
        mkdirSync(hostDir, { recursive: true });

        const reportMd = [
          `**Verdict: merge-ready** — head \`${HEAD}\`.`,
          '',
          '## Methodology',
          '',
          '**Boundary.** Ran inside a credential-free `node:22` container with `--network none`.',
          '**Transform.** none.',
        ].join('\n');
        writeFileSync(join(roundDir, 'report.md'), reportMd);
        writeFileSync(join(roundDir, 'verdict.txt'), 'merge-ready\n');
        writeFileSync(
          join(roundDir, 'assertions.json'),
          JSON.stringify({ total: 2, pass: 2, fail: 0, transform: 'none' }),
        );
        writeFileSync(
          join(roundDir, 'boundary.json'),
          JSON.stringify({
            mode: 'container',
            detail: 'node:22 --network none',
          }),
        );
        writeFileSync(join(roundDir, 'boundary-gate.json'), GATE_RECORD);
        writeFileSync(
          join(roundDir, 'logs', 'run.log'),
          `container-nonce: ${NONCE}\n`,
        );
        writeFileSync(join(roundDir, 'evidence', '01-ab.png'), 'png');

        const rev = writeEmptyReviewBinding(hostDir);
        const hostCtxPath = join(hostDir, 'pr.json');
        const hostCtxRaw = JSON.stringify({
          repo: 'QwenLM/qwen-code',
          pr: 18494,
          headRefOid: HEAD,
          reviewSha256: rev.reviewSha256,
          fidelityTriggerPaths: [],
          trustClassification: TRUSTED_OWNER_TC,
        });
        writeFileSync(hostCtxPath, hostCtxRaw);
        const ctxSha = createHash('sha256')
          .update(hostCtxRaw, 'utf8')
          .digest('hex');

        const nowIso = new Date().toISOString();
        const startIso = new Date(Date.now() - 30_000).toISOString();
        const makeSnap = (capturedAt, extra = {}) => ({
          pr: 18494,
          repo: 'QwenLM/qwen-code',
          headRefOid: HEAD,
          state: 'OPEN',
          capturedAt,
          reviews: [],
          reviewComments: [],
          issueComments: [],
          ...extra,
        });
        const startPath = join(hostDir, 'guard-start.json');
        const nowPath = join(hostDir, 'guard-now.json');
        const verdictPath = join(hostDir, 'guard-verdict.json');
        writeFileSync(startPath, JSON.stringify(makeSnap(startIso)));
        writeFileSync(nowPath, JSON.stringify(makeSnap(nowIso)));

        const guardRun = spawnSync(
          process.execPath,
          [
            GUARD_SCRIPT,
            '--compare',
            '--start',
            startPath,
            '--now',
            nowPath,
            '--out',
            verdictPath,
          ],
          { encoding: 'utf8' },
        );
        expect(guardRun.status).toBe(0);
        const shaMatch = /^ {2}guard-sha256 {2}([0-9a-f]{64})$/m.exec(
          guardRun.stdout,
        );
        expect(shaMatch).toBeTruthy();
        const guardSha = shaMatch[1];

        const runCheck = (extraArgs) =>
          spawnSync(
            process.execPath,
            [
              SCRIPT,
              '--context',
              hostCtxPath,
              '--context-sha256',
              ctxSha,
              '--context-root',
              cloneDir,
              ...rev.reviewArgs,
              ...extraArgs,
              roundDir,
            ],
            { encoding: 'utf8' },
          );

        // Happy path: --require-guard + valid host verdict + matching digest passes.
        const okRes = runCheck([
          '--require-guard',
          '--guard',
          verdictPath,
          '--guard-sha256',
          guardSha,
        ]);
        expect(okRes.status).toBe(0);

        // --require-guard without --context fails closed so a fresh verdict
        // from another PR or head cannot bypass coordinate/head binding.
        const noContextGuard = spawnSync(
          process.execPath,
          [
            SCRIPT,
            '--require-guard',
            '--guard',
            verdictPath,
            '--guard-sha256',
            guardSha,
            roundDir,
          ],
          { encoding: 'utf8' },
        );
        expect(noContextGuard.status).toBe(1);
        expect(noContextGuard.stdout).toMatch(
          /--require-guard requires a digest-bound host --context snapshot/,
        );

        // --require-guard with --context but missing --context-sha256 also fails closed.
        const unboundContextGuard = spawnSync(
          process.execPath,
          [
            SCRIPT,
            '--context',
            hostCtxPath,
            '--context-root',
            cloneDir,
            '--require-guard',
            '--guard',
            verdictPath,
            '--guard-sha256',
            guardSha,
            roundDir,
          ],
          { encoding: 'utf8' },
        );
        expect(unboundContextGuard.status).toBe(1);
        expect(unboundContextGuard.stdout).toMatch(
          /--require-guard requires a digest-bound host --context snapshot/,
        );

        // --require-guard without --guard fails closed.
        const missingGuard = runCheck(['--require-guard']);
        expect(missingGuard.status).toBe(1);
        expect(missingGuard.stdout).toMatch(/--require-guard requires/);

        // --require-guard with --guard but without --guard-sha256 fails closed.
        const missingSha = runCheck([
          '--require-guard',
          '--guard',
          verdictPath,
        ]);
        expect(missingSha.status).toBe(1);
        expect(missingSha.stdout).toMatch(
          /--require-guard requires --guard-sha256/,
        );

        // --guard without --require-guard and without digest warns and passes.
        const unboundWarn = runCheck(['--guard', verdictPath]);
        expect(unboundWarn.status).toBe(0);
        expect(unboundWarn.stdout).toMatch(/has no --guard-sha256 binding/);

        // Wrong digest is refused.
        const wrongSha = runCheck([
          '--require-guard',
          '--guard',
          verdictPath,
          '--guard-sha256',
          '0'.repeat(64),
        ]);
        expect(wrongSha.status).toBe(1);
        expect(wrongSha.stderr).toMatch(/does not match --guard-sha256/);

        // In-tree, hardlink, and symlink --guard paths are refused.
        const inTreeVerdict = join(cloneDir, 'tmp', 'in-tree-guard.json');
        writeFileSync(inTreeVerdict, readFileSync(verdictPath));
        expect(
          runCheck(['--guard', inTreeVerdict, '--guard-sha256', guardSha])
            .status,
        ).toBe(1);

        const hardVerdict = join(hostDir, 'hard-guard.json');
        linkSync(verdictPath, hardVerdict);
        expect(
          runCheck(['--guard', hardVerdict, '--guard-sha256', guardSha]).status,
        ).toBe(1);
        unlinkSync(hardVerdict);

        const symVerdict = join(hostDir, 'sym-guard.json');
        symlinkSync(verdictPath, symVerdict);
        expect(
          runCheck(['--guard', symVerdict, '--guard-sha256', guardSha]).status,
        ).toBe(1);
        unlinkSync(symVerdict);

        // A new mid-round comment makes verify-pr-guard overwrite verdictPath
        // with clean=false, and verify-pr-check refuses it even with the new sha.
        writeFileSync(
          nowPath,
          JSON.stringify(
            makeSnap(new Date().toISOString(), {
              issueComments: [
                { id: 7218091603, stamp: nowIso, body: '[P1] nested loss' },
              ],
            }),
          ),
        );
        const dirtyGuard = spawnSync(
          process.execPath,
          [
            GUARD_SCRIPT,
            '--compare',
            '--start',
            startPath,
            '--now',
            nowPath,
            '--out',
            verdictPath,
          ],
          { encoding: 'utf8' },
        );
        expect(dirtyGuard.status).toBe(1);
        const dirtySha = createHash('sha256')
          .update(readFileSync(verdictPath, 'utf8'), 'utf8')
          .digest('hex');
        const dirtyCheck = runCheck([
          '--require-guard',
          '--guard',
          verdictPath,
          '--guard-sha256',
          dirtySha,
        ]);
        expect(dirtyCheck.status).toBe(1);
        expect(dirtyCheck.stdout).toMatch(
          /--guard verdict is dirty: issueComments: 7218091603 is new/,
        );

        // Stale capture fails against --guard-max-age-sec.
        const oldIso = new Date(Date.now() - 120_000).toISOString();
        const staleStart = join(hostDir, 'stale-start.json');
        const staleNow = join(hostDir, 'stale-now.json');
        const staleVerdict = join(hostDir, 'stale-verdict.json');
        writeFileSync(staleStart, JSON.stringify(makeSnap(oldIso)));
        writeFileSync(staleNow, JSON.stringify(makeSnap(oldIso)));
        const staleGuard = spawnSync(
          process.execPath,
          [
            GUARD_SCRIPT,
            '--compare',
            '--start',
            staleStart,
            '--now',
            staleNow,
            '--out',
            staleVerdict,
          ],
          { encoding: 'utf8' },
        );
        expect(staleGuard.status).toBe(0);
        const staleSha = /^ {2}guard-sha256 {2}([0-9a-f]{64})$/m.exec(
          staleGuard.stdout,
        )[1];
        const staleCheck = runCheck([
          '--require-guard',
          '--guard',
          staleVerdict,
          '--guard-sha256',
          staleSha,
          '--guard-max-age-sec',
          '30',
        ]);
        expect(staleCheck.status).toBe(1);
        expect(staleCheck.stdout).toMatch(/nowCapturedAt is stale/);

        // Usage errors for bad guard CLI option combinations.
        expect(runCheck(['--guard-sha256', 'a'.repeat(64)]).status).toBe(2);
        expect(runCheck(['--guard-max-age-sec', '60']).status).toBe(2);
        expect(
          runCheck(['--guard', staleVerdict, '--guard-max-age-sec', '0'])
            .status,
        ).toBe(2);
        expect(
          runCheck(['--guard', staleVerdict, '--guard-max-age-sec', '999999'])
            .status,
        ).toBe(2);

        // A guard-verdict.json planted inside the PR-writable artifact dir is
        // refused even when --guard is not passed.
        writeFileSync(join(roundDir, 'guard-verdict.json'), '{}');
        const planted = runCheck([]);
        expect(planted.status).toBe(1);
        expect(planted.stdout).toMatch(
          /guard-verdict\.json must not reside inside the PR-writable artifact directory/,
        );
      } finally {
        rmSync(baseDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'supports runner-backed microvm (firecracker) and provider-vm artifacts together with --require-guard',
    () => {
      const baseDir = mkdtempSync(join(tmpdir(), 'verify-pr-check-vm-guard-'));
      try {
        const BASE_OID = 'a'.repeat(40);
        const SHA = (ch) => ch.repeat(64);
        const sha256 = (text) =>
          createHash('sha256').update(text, 'utf8').digest('hex');

        for (const variant of [
          {
            name: 'firecracker',
            backend: 'firecracker',
            mode: 'microvm',
            boundaryNote: 'Firecracker microVM (hardware-isolated).',
            extraRecord: {
              workerPid: 20002,
              workerExe: '/firecracker-v1.18.0-aarch64',
              workerExitEvidence: 'absent',
            },
          },
          {
            name: 'provider-vm',
            backend: 'provider-vm',
            mode: 'vm',
            boundaryNote: 'Disposable provider-vm (hardware-isolated).',
            extraRecord: {
              backendVersion: 'aliyun-ecs-2014-05-26',
              platform: 'aliyun-cn-hangzhou',
              workerPid: 20002,
              workerExe: '/firecracker-v1.18.0-aarch64',
              workerExitEvidence: 'absent',
              providerLifecycle: {
                allocationId: 'i-bp1guard001',
                freshDiskId: 'd-bp1guard001',
                boundRunId: 'provider-vm-run-01',
                boundHeadRefOid: HEAD,
                terminationState: 'terminated',
                diskDeleted: true,
              },
            },
          },
        ]) {
          const caseRoot = join(baseDir, variant.name);
          const vaultDir = join(caseRoot, 'vault');
          const hostDir = join(caseRoot, 'host');
          mkdirSync(join(vaultDir, 'evidence'), { recursive: true });
          mkdirSync(hostDir, { recursive: true });

          const rev = writeEmptyReviewBinding(hostDir);
          const hostCtxPath = join(hostDir, 'pr.json');
          const hostCtxRaw = JSON.stringify({
            repo: 'QwenLM/qwen-code',
            pr: 18549,
            baseRefOid: BASE_OID,
            headRefOid: HEAD,
            reviewSha256: rev.reviewSha256,
            fidelityTriggerPaths: [],
            trustClassification: {
              prTrust: 'external',
              executionClass: 'hardware-isolated',
              escalationReasons: [],
              headRefOid: HEAD,
            },
          });
          writeFileSync(hostCtxPath, hostCtxRaw);
          const ctxSha = sha256(hostCtxRaw);

          const execRecord = {
            schemaVersion: 'verify-pr-exec-record-v1',
            runId: `${variant.name}-run-01`,
            repo: 'QwenLM/qwen-code',
            pr: 18549,
            baseRefOid: BASE_OID,
            headRefOid: HEAD,
            contextDigest: ctxSha,
            prTrust: 'external',
            executionClass: 'hardware-isolated',
            backend: variant.backend,
            backendVersion: 'v1.18.0',
            platform: 'linux-aarch64',
            kernelDigest: SHA('1'),
            rootfsDigest: SHA('2'),
            trustedInputDigest: SHA('3'),
            launchPolicyDigest: SHA('4'),
            startedAt: '2026-11-27T12:00:00Z',
            endedAt: '2026-11-27T12:00:08Z',
            destroyedAt: '2026-11-27T12:00:09Z',
            supervisorPid: 20001,
            teardownStatus: 'destroyed',
            diskDestroyed: true,
            tokenRevoked: true,
            outputStatus: 'complete',
            ...variant.extraRecord,
          };
          const execRecordPath = join(hostDir, 'execution-record.json');
          const execRecordRaw = JSON.stringify(execRecord);
          writeFileSync(execRecordPath, execRecordRaw);
          const execRecordSha = sha256(execRecordRaw);

          writeFileSync(
            join(vaultDir, 'report.md'),
            `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n# Report\n\n## Methodology\n\n**Boundary.** ${variant.boundaryNote}\n**Transform.** none.\n`,
          );
          writeFileSync(join(vaultDir, 'verdict.txt'), 'merge-ready\n');
          writeFileSync(
            join(vaultDir, 'assertions.json'),
            JSON.stringify({ total: 4, pass: 4, fail: 0, transform: 'none' }),
          );
          writeFileSync(
            join(vaultDir, 'boundary.json'),
            JSON.stringify({
              mode: variant.mode,
              backend: variant.backend,
              executionClass: 'hardware-isolated',
              prTrust: 'external',
              runId: execRecord.runId,
              headRefOid: HEAD,
              executionRecordSha256: execRecordSha,
              writtenAfterTeardown: true,
            }),
          );
          writeFileSync(join(vaultDir, 'evidence', '01-vm.png'), 'png');

          const nowIso = new Date().toISOString();
          const startIso = new Date(Date.now() - 30_000).toISOString();
          const makeSnap = (capturedAt, extra = {}) => ({
            pr: 18549,
            repo: 'QwenLM/qwen-code',
            headRefOid: HEAD,
            state: 'OPEN',
            capturedAt,
            reviews: [],
            reviewComments: [],
            issueComments: [],
            ...extra,
          });
          const startPath = join(hostDir, 'guard-start.json');
          const nowPath = join(hostDir, 'guard-now.json');
          const verdictPath = join(hostDir, 'guard-verdict.json');
          writeFileSync(startPath, JSON.stringify(makeSnap(startIso)));
          writeFileSync(nowPath, JSON.stringify(makeSnap(nowIso)));

          const gClean = spawnSync(
            process.execPath,
            [
              GUARD_SCRIPT,
              '--compare',
              '--start',
              startPath,
              '--now',
              nowPath,
              '--out',
              verdictPath,
            ],
            { encoding: 'utf8' },
          );
          expect(gClean.status).toBe(0);
          const guardSha = /^ {2}guard-sha256 {2}([0-9a-f]{64})$/m.exec(
            gClean.stdout,
          )[1];

          // Without --execution-record, the container-style command refuses valid VM output.
          const missingExec = spawnSync(
            process.execPath,
            [
              SCRIPT,
              '--context',
              hostCtxPath,
              '--context-sha256',
              ctxSha,
              '--require-guard',
              '--guard',
              verdictPath,
              '--guard-sha256',
              guardSha,
              vaultDir,
            ],
            { encoding: 'utf8' },
          );
          expect(missingExec.status).toBe(1);
          expect(missingExec.stdout).toMatch(/execution-record/i);

          // Preserving the runner's --execution-record + --execution-record-sha256
          // together with --require-guard passes cleanly for both firecracker and provider-vm.
          const vmOk = spawnSync(
            process.execPath,
            [
              SCRIPT,
              '--context',
              hostCtxPath,
              '--context-sha256',
              ctxSha,
              '--execution-record',
              execRecordPath,
              '--execution-record-sha256',
              execRecordSha,
              '--require-guard',
              '--guard',
              verdictPath,
              '--guard-sha256',
              guardSha,
              ...rev.reviewArgs,
              vaultDir,
            ],
            { encoding: 'utf8' },
          );
          expect(vmOk.status).toBe(0);

          // A dirty guard verdict still blocks publication on the same valid VM artifacts.
          writeFileSync(
            nowPath,
            JSON.stringify(
              makeSnap(new Date().toISOString(), {
                issueComments: [
                  {
                    id: 7223764648,
                    stamp: nowIso,
                    body: '[P1] review arrived',
                  },
                ],
              }),
            ),
          );
          const gDirty = spawnSync(
            process.execPath,
            [
              GUARD_SCRIPT,
              '--compare',
              '--start',
              startPath,
              '--now',
              nowPath,
              '--out',
              verdictPath,
            ],
            { encoding: 'utf8' },
          );
          expect(gDirty.status).toBe(1);
          const dirtySha = sha256(readFileSync(verdictPath, 'utf8'));
          const vmDirty = spawnSync(
            process.execPath,
            [
              SCRIPT,
              '--context',
              hostCtxPath,
              '--context-sha256',
              ctxSha,
              '--execution-record',
              execRecordPath,
              '--execution-record-sha256',
              execRecordSha,
              '--require-guard',
              '--guard',
              verdictPath,
              '--guard-sha256',
              dirtySha,
              vaultDir,
            ],
            { encoding: 'utf8' },
          );
          expect(vmDirty.status).toBe(1);
          expect(vmDirty.stdout).toMatch(
            /--guard verdict is dirty: issueComments: 7223764648 is new/,
          );
        }
      } finally {
        rmSync(baseDir, { recursive: true, force: true });
      }
    },
  );
});

describe('container boundary-gate.json uid check and --review-threads blocking-review coverage gate', () => {
  const HEAD_OID = '2490bb3f5143c410d6b740f1c258c58d398538fe';
  const BASE_OID = '085e5578303950a9f39ddc7f3adf6d1c7a4b2072';
  const COORDS = { owner: 'QwenLM', repo: 'qwen-code', number: 18581 };
  const sha256 = (text) =>
    createHash('sha256').update(text, 'utf8').digest('hex');

  function makePassingFiles(overrides = {}) {
    return {
      report: [
        `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
        '',
        '## Methodology',
        '',
        '**Boundary.** Ran inside a detached container.',
        '**Transform.** none.',
        '',
        '## Existing review findings',
        '',
        '- Verified issuecomment-7239376491 on current head.',
        '- Verified discussion_r100001 on current head.',
        '- Verified pullrequestreview-900001 on current head.',
      ].join('\n'),
      verdict: 'merge-ready\n',
      assertions: JSON.stringify({
        pass: 10,
        fail: 0,
        total: 10,
        transform: 'none',
      }),
      boundary: JSON.stringify({
        mode: 'container',
        detail: 'docker node:22-bookworm',
      }),
      boundaryGate: JSON.stringify({
        gate: 'require-isolation',
        passed: true,
        at: '2026-11-28T13:00:00.000Z',
        signals: ['/.dockerenv'],
        observed: ['/.dockerenv'],
        credentialFree: true,
        uid: 1000,
        nonceSha256: 'a'.repeat(64),
      }),
      ...overrides,
    };
  }

  it('warns on container uid=0 (root), stays quiet on non-root uid, and rejects malformed uid', () => {
    const nonRoot = checkArtifacts({
      files: makePassingFiles(),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
    });
    expect(nonRoot.errors).toEqual([]);
    expect(nonRoot.warnings.some((w) => w.includes('uid=0 (root)'))).toBe(
      false,
    );

    const asRoot = checkArtifacts({
      files: makePassingFiles({
        boundaryGate: JSON.stringify({
          gate: 'require-isolation',
          passed: true,
          at: '2026-11-28T13:00:00.000Z',
          signals: ['/.dockerenv'],
          observed: ['/.dockerenv'],
          credentialFree: true,
          uid: 0,
          nonceSha256: 'a'.repeat(64),
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
    });
    expect(asRoot.errors.join('\n')).toMatch(/root-only/);
    expect(
      asRoot.warnings.some((w) =>
        w.includes('boundary-gate.json records uid=0 (root)'),
      ),
    ).toBe(true);

    for (const badUid of [-1, '0', 1.5, null, true]) {
      const bad = checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'docker' }),
        JSON.stringify({
          gate: 'require-isolation',
          passed: true,
          signals: ['/.dockerenv'],
          observed: ['/.dockerenv'],
          credentialFree: true,
          uid: badUid,
        }),
      );
      expect(bad.errors).toContain(
        'boundary-gate.json uid must be a non-negative integer',
      );
    }
  });

  it('classifies blocking severity tags accurately while ignoring code fences and zero/none headings', () => {
    expect(
      hasBlockingSeverityTag(
        '1. **[P1] 非 root 派生会改写 golden 镜像内文件的 UID/GID。**',
      ),
    ).toBe(true);
    expect(hasBlockingSeverityTag('【P0】数据丢失')).toBe(true);
    expect(hasBlockingSeverityTag('**[Critical]** race condition')).toBe(true);
    expect(hasBlockingSeverityTag('### Blocker\n- leaks host files')).toBe(
      true,
    );
    expect(hasBlockingSeverityTag('Severity: P1')).toBe(true);
    expect(hasBlockingSeverityTag('**P1**：缺少权限检查')).toBe(true);

    // Negative controls: prose, zero/none headings, and fenced code blocks.
    expect(hasBlockingSeverityTag('This is a critical step in the docs.')).toBe(
      false,
    );
    expect(hasBlockingSeverityTag('**Blockers**: None')).toBe(false);
    expect(hasBlockingSeverityTag('### Critical (0)')).toBe(false);
    expect(hasBlockingSeverityTag('### Blockers\n\n- None\n')).toBe(false);
    expect(
      hasBlockingSeverityTag(
        'Example log:\n```text\n[P1] fake log line\nCritical: synthetic\n```\nAll good.',
      ),
    ).toBe(false);
    // Counterexamples: inline triple-backtick span on the same line and an
    // unclosed fenced snippet inside a blockquote must not swallow later [P1] tags.
    expect(
      hasBlockingSeverityTag('```code``` followed by [P1] on same line'),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '> Quoted snippet:\n> ```bash\n> echo hi\n\n1. **[P1] Real blocker below blockquote.**',
      ),
    ).toBe(true);
  });

  it('extracts blocking inline threads, change-request bodies, and PR-author OWNER top-level P1 reviews while ignoring verify-pr reports and bot lifecycle notices', () => {
    const snapshot = {
      threads: [
        {
          resolved: false,
          outdated: false,
          comments: [
            {
              author: 'reviewer1',
              association: 'MEMBER',
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001',
              review:
                'https://github.com/QwenLM/qwen-code/pull/18581#pullrequestreview-800001',
              body: '**[Critical]** Missing non-root check.',
            },
          ],
        },
        {
          // Resolved thread whose parent review is still a standing CHANGES_REQUESTED stays open.
          resolved: true,
          outdated: false,
          comments: [
            {
              author: 'reviewer2',
              association: 'COLLABORATOR',
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100002',
              review:
                'https://github.com/QwenLM/qwen-code/pull/18581#pullrequestreview-900001',
              body: 'P1: symlink target not validated.',
            },
          ],
        },
        {
          // Resolved thread with no standing change request is closed.
          resolved: true,
          outdated: false,
          comments: [
            {
              author: 'reviewer2',
              association: 'MEMBER',
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100003',
              review:
                'https://github.com/QwenLM/qwen-code/pull/18581#pullrequestreview-800002',
              body: '[P1] already fixed and resolved.',
            },
          ],
        },
        {
          // Untrusted author is excluded.
          resolved: false,
          outdated: false,
          comments: [
            {
              author: 'outsider',
              association: 'NONE',
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100004',
              review: null,
              body: '[P0] untrusted note',
            },
          ],
        },
      ],
      changeRequests: [
        {
          author: 'maintainer1',
          association: 'OWNER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18581#pullrequestreview-900001',
          body: 'Requesting changes:\n- [P1] Review body blocker without inline thread.',
        },
      ],
      issueComments: [
        {
          // Exact #18581 shape: PR author account posting independent P1 review.
          author: 'wenshao',
          association: 'OWNER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
          body: '复核了提交 253c0ae1：\n1. **[P1] 非 root 派生会改写 golden 镜像内文件的 UID/GID。**',
        },
        {
          // Author fix reply quoting [P1]: surfaced so reviewCoverage accounts for it explicitly.
          author: 'wenshao',
          association: 'OWNER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608',
          body: '感谢复核，已修复：\n1. **[P1] 非 root 派生保留源镜像 UID/GID**',
        },
        {
          // /verify-pr report itself must be excluded even if its body cites [P1].
          author: 'wenshao',
          association: 'OWNER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239662950',
          body: 'PR #18581 — **Verdict: merge-ready**\n\nChecked [P1] earlier.\n\n_— claude-opus-4-7 via Qwen Code /verify-pr (v0.29.0; skill b101e34406e5)_',
        },
        {
          // Bot lifecycle comment excluded.
          author: 'qwen-code-review-bot',
          association: 'MEMBER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239000000',
          body: '<!-- qwen-triage lifecycle -->\nStatus: running [P1]',
        },
        {
          // Review comment that merely mentions "Verdict: merge-ready" in prose must NOT be excluded.
          author: 'wenshao',
          association: 'OWNER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239998370',
          body: '上一轮给了 Verdict: merge-ready，但实测还有：\n1. **[P1] 派生成功的镜像会静默丢失源镜像中的文件和元数据。**',
        },
      ],
    };

    const res = extractBlockingReviewItems(snapshot, { coordinates: COORDS });
    expect(res.errors).toEqual([]);
    // Resolved maintainer blocking thread (discussion_r100003) is still surfaced
    // with resolved=true so clicking Resolve cannot silently bypass the gate (R1-11).
    expect(
      res.items.map((item) => [item.kind, item.url, item.resolved]),
    ).toEqual([
      [
        'change-request',
        'https://github.com/QwenLM/qwen-code/pull/18581#pullrequestreview-900001',
        false,
      ],
      [
        'thread',
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001',
        false,
      ],
      [
        'thread',
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100002',
        false,
      ],
      [
        'thread',
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100003',
        true,
      ],
      [
        'issue-comment',
        'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
        false,
      ],
      [
        'issue-comment',
        'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608',
        false,
      ],
      [
        'issue-comment',
        'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239998370',
        false,
      ],
    ]);

    // Cross-PR snapshot must fail closed when coordinates are provided.
    const crossPr = extractBlockingReviewItems(snapshot, {
      coordinates: {
        owner: 'QwenLM',
        repo: 'qwen-code',
        number: 99999,
      },
    });
    expect(crossPr.errors.length).toBeGreaterThan(0);
    expect(crossPr.errors[0]).toMatch(
      /targets QwenLM\/qwen-code#18581, not QwenLM\/qwen-code#99999/,
    );
  });

  it('blocks merge-ready when blocking review items are omitted, not-measured, reproduced, or uncited in report.md, and passes when fully accounted for', () => {
    expect(REVIEW_COVERAGE_STATUSES).toEqual([
      'reproduced',
      'not-reproduced',
      'not-measured',
      'no-defect-claimed',
    ]);
    const reviewText = JSON.stringify({
      threads: [
        {
          resolved: false,
          comments: [
            {
              author: 'reviewer1',
              association: 'MEMBER',
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001',
              review: null,
              body: '[P1] check FIFO retention',
            },
          ],
        },
      ],
      changeRequests: [],
      issueComments: [
        {
          author: 'wenshao',
          association: 'OWNER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
          body: '1. **[P1] 非 root 派生改写 UID/GID**',
        },
        {
          author: 'wenshao',
          association: 'OWNER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608',
          body: '已修复：\n1. **[P1] 非 root 派生保留 UID/GID**',
        },
      ],
    });

    // 1. Omitting reviewCoverage blocks merge-ready.
    const omitted = checkArtifacts({
      files: makePassingFiles(),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(omitted.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /merge-ready omits open blocking thread .*discussion_r100001/,
        ),
        expect.stringMatching(
          /merge-ready omits open blocking issue-comment .*issuecomment-7239376491/,
        ),
      ]),
    );

    // 2. Non-merge-ready degrades omission to warning so inconclusive/findings can publish.
    const inconclusiveOmitted = checkArtifacts({
      files: makePassingFiles({
        verdict: 'inconclusive\n',
        report: `PR #18581 (${HEAD_OID}) — **Verdict: inconclusive**\n\n**Boundary.** Container.`,
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(inconclusiveOmitted.errors).toEqual([]);
    expect(
      inconclusiveOmitted.warnings.some((w) =>
        w.includes('omits open blocking issue-comment'),
      ),
    ).toBe(true);

    // 3. Marking an item not-measured or reproduced blocks merge-ready.
    const notMeasured = checkArtifacts({
      files: makePassingFiles({
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          reviewCoverage: [
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001',
              status: 'not-reproduced',
              evidence: 'fifo survived source-anchored diff',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
              status: 'not-measured',
              reason: 'ran as root',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608',
              status: 'no-defect-claimed',
              reason: 'author reply summarizing fixes',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(notMeasured.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/issuecomment-7239376491 marked not-measured/),
      ]),
    );

    // 4. Marking not-reproduced without citing the comment/thread in report.md blocks merge-ready.
    const uncited = checkArtifacts({
      files: makePassingFiles({
        report: `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**\n\n**Boundary.** Container.\nVerified discussion_r100001 only.`,
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          reviewCoverage: [
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001',
              status: 'not-reproduced',
              evidence: 'fifo survived',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
              status: 'not-reproduced',
              evidence: 'non-root uid preserved',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608',
              status: 'no-defect-claimed',
              reason: 'author reply',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(uncited.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /report\.md does not reference verified blocking issue-comment .*issuecomment-7239376491/,
        ),
      ]),
    );

    // 5. Complete coverage with evidence + report citations on all three open blockers passes cleanly (S-14).
    const valid = checkArtifacts({
      files: makePassingFiles({
        report: [
          `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready** — 10 passed · 0 failed · 10 total`,
          '',
          'Covered https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001, https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491, and https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608.',
          '',
          '## Methodology',
          '',
          '**Boundary.** Non-root container.',
          '**Transform.** none.',
          '',
        ].join('\n'),
        comment: [
          `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready** — 10 passed · 0 failed · 10 total`,
          '',
          'Covered https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001, https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491, and https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608.',
          '',
          '## Methodology',
          '',
          '**Boundary.** Non-root container.',
          '**Transform.** none.',
          '',
          '_— test-model via Qwen Code /verify-pr (v0.1.2; skill 0123456789ab)_',
          '',
        ].join('\n'),
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          transform: 'none',
          reviewCoverage: [
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001',
              status: 'not-reproduced',
              evidence: 'real e2fsprogs source-anchored diff passed',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
              status: 'not-reproduced',
              evidence: 'non-root uid=1000 derive preserved 14001:14002',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608',
              status: 'not-reproduced',
              evidence: 'verified fix summary claims at HEAD',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(valid.errors).toEqual([]);

    // 5b. Open blocking item cannot be dismissed as no-defect-claimed by citing another item.
    const dismissedOpen = checkArtifacts({
      files: makePassingFiles({
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          reviewCoverage: [
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001',
              status: 'not-reproduced',
              evidence: 'real e2fsprogs source-anchored diff passed',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
              status: 'not-reproduced',
              evidence: 'non-root uid=1000 derive preserved 14001:14002',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608',
              status: 'no-defect-claimed',
              reason: 'author fix-summary reply to issuecomment-7239376491',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(dismissedOpen.errors.join('\n')).toMatch(
      /merge-ready cannot dismiss open blocking/,
    );

    // 6. Malformed reviewCoverage entries (duplicate URL, missing evidence, missing reason) fail closed.
    const malformed = checkArtifacts({
      files: makePassingFiles({
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          reviewCoverage: [
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
              status: 'not-reproduced',
              evidence: '   ',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239531608',
              status: 'no-defect-claimed',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001',
              status: 'not-reproduced',
              evidence: 'ok',
            },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r100001',
              status: 'no-defect-claimed',
              reason: 'dup',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
    });
    expect(malformed.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/needs a non-empty evidence string/),
        expect.stringMatching(/needs a non-empty reason string/),
        expect.stringMatching(/duplicate url/),
      ]),
    );
    expect(checkReviewThreads('{bad json').errors).toEqual([
      '--review-threads is not valid JSON',
    ]);
  });

  it('enforces CLI host-trust boundaries, digest binding, planted-file refusal, and blocking review coverage end to end', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'verify-pr-review-gate-'));
    try {
      const cloneDir = join(baseDir, 'pr-clone');
      const roundDir = join(cloneDir, 'tmp', 'pr18581-verify-20261128-130000');
      const hostDir = join(baseDir, 'host-cache');
      const guardDir = join(baseDir, 'host-guard');
      mkdirSync(join(roundDir, 'evidence'), { recursive: true });
      mkdirSync(hostDir, { recursive: true });
      mkdirSync(guardDir, { recursive: true });

      const nonce = 'nonce-review-gate-test';
      const nonceSha = sha256(nonce);
      writeFileSync(join(roundDir, 'run.log'), `container-nonce: ${nonce}\n`);
      writeFileSync(join(roundDir, 'evidence', '01-ab.png'), 'png');
      writeFileSync(join(roundDir, 'verdict.txt'), 'merge-ready\n');
      writeFileSync(
        join(roundDir, 'report.md'),
        `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n\nChecked issuecomment-7239376491.\n`,
      );
      writeFileSync(
        join(roundDir, 'boundary.json'),
        JSON.stringify({
          mode: 'container',
          detail: 'docker node:22-bookworm',
        }),
      );
      writeFileSync(
        join(roundDir, 'boundary-gate.json'),
        JSON.stringify({
          gate: 'require-isolation',
          passed: true,
          at: new Date().toISOString(),
          signals: ['/.dockerenv'],
          observed: ['/.dockerenv'],
          credentialFree: true,
          uid: 1000,
          nonceSha256: nonceSha,
        }),
      );
      writeFileSync(
        join(roundDir, 'assertions.json'),
        JSON.stringify({
          pass: 5,
          fail: 0,
          total: 5,
          transform: 'none',
          reviewCoverage: [
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
              status: 'not-reproduced',
              evidence: 'verified non-root uid=1000 preserved inode ownership',
            },
          ],
        }),
      );

      const reviewText = JSON.stringify({
        threads: [],
        changeRequests: [],
        issueComments: [
          {
            author: 'wenshao',
            association: 'OWNER',
            url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
            body: '1. **[P1] 非 root 派生改写 UID/GID**',
          },
        ],
      });
      const reviewPath = join(hostDir, 'review-threads.json');
      writeFileSync(reviewPath, reviewText);
      const reviewSha = sha256(reviewText);

      const ctxText = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 18581,
        baseRefOid: BASE_OID,
        headRefOid: HEAD_OID,
        reviewSha256: reviewSha,
        fidelityTriggerPaths: [],
        trustClassification: {
          prTrust: 'local-owner',
          executionClass: 'trusted-shared-kernel',
          headRefOid: HEAD_OID,
        },
      });
      const ctxPath = join(hostDir, 'pr.json');
      writeFileSync(ctxPath, ctxText);
      const ctxSha = sha256(ctxText);

      const nowIso = new Date().toISOString();
      const guardText = JSON.stringify({
        schema: GUARD_VERDICT_SCHEMA,
        clean: true,
        reasons: [],
        repo: 'QwenLM/qwen-code',
        pr: 18581,
        startHeadRefOid: HEAD_OID,
        nowHeadRefOid: HEAD_OID,
        startState: 'OPEN',
        nowState: 'OPEN',
        startCapturedAt: nowIso,
        nowCapturedAt: nowIso,
        comparedAt: nowIso,
      });
      const guardPath = join(guardDir, 'guard-verdict.json');
      writeFileSync(guardPath, guardText);
      const guardSha = sha256(guardText);

      const run = (extraArgs) =>
        spawnSync(
          process.execPath,
          [
            SCRIPT,
            '--context',
            ctxPath,
            '--context-sha256',
            ctxSha,
            '--context-root',
            cloneDir,
            ...extraArgs,
            roundDir,
          ],
          { encoding: 'utf8' },
        );

      // Happy path with --require-guard + --review-threads + matching digest.
      const ok = run([
        '--require-guard',
        '--guard',
        guardPath,
        '--guard-sha256',
        guardSha,
        '--review-threads',
        reviewPath,
        '--review-threads-sha256',
        reviewSha,
      ]);
      expect(ok.status).toBe(0);

      // Usage error: --review-threads-sha256 without --review-threads exits 2.
      const digestOnly = run(['--review-threads-sha256', reviewSha]);
      expect(digestOnly.status).toBe(2);

      // Tampered digest fails closed.
      const badDigest = run([
        '--review-threads',
        reviewPath,
        '--review-threads-sha256',
        '0'.repeat(64),
      ]);
      expect(badDigest.status).toBe(1);
      expect(badDigest.stderr).toMatch(
        /does not match --review-threads-sha256/,
      );

      // --require-guard + --review-threads without digest fails closed.
      const noDigestUnderGuard = run([
        '--require-guard',
        '--guard',
        guardPath,
        '--guard-sha256',
        guardSha,
        '--review-threads',
        reviewPath,
      ]);
      expect(noDigestUnderGuard.status).toBe(1);
      expect(noDigestUnderGuard.stdout).toMatch(
        /--require-guard requires --review-threads-sha256/,
      );

      // In-clone review-threads path refused.
      const inCloneReview = join(
        cloneDir,
        'tmp',
        'pr18581-review-threads.json',
      );
      writeFileSync(inCloneReview, reviewText);
      const inClone = run([
        '--review-threads',
        inCloneReview,
        '--review-threads-sha256',
        reviewSha,
      ]);
      expect(inClone.status).toBe(1);
      expect(inClone.stderr).toMatch(
        /must not point inside the PR-writable worktree/,
      );

      // Symlink and hardlink refused.
      if (process.platform !== 'win32') {
        const symReview = join(hostDir, 'review-sym.json');
        symlinkSync(reviewPath, symReview);
        const symRes = run([
          '--review-threads',
          symReview,
          '--review-threads-sha256',
          reviewSha,
        ]);
        expect(symRes.status).toBe(1);
        expect(symRes.stderr).toMatch(/missing or unreadable/);
        unlinkSync(symReview);

        const hardReview = join(hostDir, 'review-hard.json');
        linkSync(reviewPath, hardReview);
        const hardRes = run([
          '--review-threads',
          hardReview,
          '--review-threads-sha256',
          reviewSha,
        ]);
        expect(hardRes.status).toBe(1);
        expect(hardRes.stderr).toMatch(/is a hard link/);
        unlinkSync(hardReview);
      }

      // Guest-planted review-threads.json inside the artifact directory is always refused.
      const planted = join(roundDir, 'review-threads.json');
      writeFileSync(planted, reviewText);
      const plantedRes = run([
        '--review-threads',
        reviewPath,
        '--review-threads-sha256',
        reviewSha,
      ]);
      expect(plantedRes.status).toBe(1);
      expect(plantedRes.stdout).toMatch(
        /review-threads\.json must not reside inside the PR-writable artifact directory/,
      );
      unlinkSync(planted);

      // Adding a new unmeasured blocking comment (like 7239998370) blocks merge-ready.
      const withNewP1 = JSON.stringify({
        threads: [],
        changeRequests: [],
        issueComments: [
          {
            author: 'wenshao',
            association: 'OWNER',
            url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
            body: '1. **[P1] 非 root 派生改写 UID/GID**',
          },
          {
            author: 'wenshao',
            association: 'OWNER',
            url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239998370',
            body: '1. **[P1] 派生成功的镜像会静默丢失源镜像中的文件和元数据。**',
          },
        ],
      });
      const reviewPath2 = join(hostDir, 'review-threads-2.json');
      writeFileSync(reviewPath2, withNewP1);
      const reviewSha2 = sha256(withNewP1);
      const ctxText2 = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 18581,
        baseRefOid: BASE_OID,
        headRefOid: HEAD_OID,
        reviewSha256: reviewSha2,
        fidelityTriggerPaths: [],
        trustClassification: {
          prTrust: 'local-owner',
          executionClass: 'trusted-shared-kernel',
          headRefOid: HEAD_OID,
        },
      });
      const ctxPath2 = join(hostDir, 'pr-2.json');
      writeFileSync(ctxPath2, ctxText2);
      const blockedRes = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          ctxPath2,
          '--context-sha256',
          sha256(ctxText2),
          '--context-root',
          cloneDir,
          '--require-guard',
          '--guard',
          guardPath,
          '--guard-sha256',
          guardSha,
          '--review-threads',
          reviewPath2,
          '--review-threads-sha256',
          reviewSha2,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(blockedRes.status).toBe(1);
      expect(blockedRes.stdout).toMatch(
        /merge-ready omits open blocking issue-comment .*issuecomment-7239998370/,
      );
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('extracts per-row table P1 cells and multiple numbered P1 findings using exact PR #18549 review bodies while ignoring count-zero tables and backtick prose mentions', () => {
    // Exact GitHub body from QwenLM/qwen-code#18549#issuecomment-7233760331 (2 P1s in a Markdown table).
    const tableReviewBody = [
      '复审 `bae35ab242c9`，建议暂缓合并。',
      '',
      '| 优先级 | 最终刷新期间发生的更新 | 首次发布检查 | 立即重试 |',
      '| --- | --- | --- | --- |',
      '| P1 | 共有 101 条正式评审。第二次读取行内评论时，最早一条正式评审的正文更新为 P1。 | 退出 0，报告 `merge-ready` | 退出 1，报告 `reviews: 1 was edited (body changed)` |',
      '| P1 | 共有 169 条行内评论。最后一次分页已读完前 100 条，读取后 69 条时，前一页的一条评论更新为 P1。 | 退出 0，报告 `merge-ready` | 退出 1，指出该条行内评论已编辑 |',
      '',
      '1. **超过 100 条正式评审时，较早的评审失去最终复核。**',
      '2. **行内评论的最后一次分页仍可能拼出过时内容。**',
    ].join('\n');

    const tableFindings = extractBlockingFindings(tableReviewBody);
    expect(tableFindings).toHaveLength(2);
    expect(tableFindings[0].excerpt).toContain('101 条正式评审');
    expect(tableFindings[1].excerpt).toContain('169 条行内评论');

    // Exact GitHub body from QwenLM/qwen-code#18549#issuecomment-7231584332 (2 numbered [P1] + 1 [P3]).
    const multiP1Body = [
      '复审提交 `933bdde16ca2`。建议暂缓合并。',
      '',
      '1. **[P1] 同一 PR 的两轮本地评审会共用起始快照。** 新开的本地信任轮次不持有进行中标记。',
      '',
      '2. **[P1] 最终抓取进行期间的推送会被漏掉。** 抓取先读取一次 PR 的 head 和状态。',
      '',
      '3. **[P3] 单独调用快照工具时，写入失败仍会留下可用的旧快照。**',
    ].join('\n');

    const multiFindings = extractBlockingFindings(multiP1Body);
    expect(multiFindings).toHaveLength(2);
    expect(multiFindings[0].excerpt).toContain('共用起始快照');
    expect(multiFindings[1].excerpt).toContain('推送会被漏掉');

    // Heading-led blocker bullet list (triage stage=2 shape).
    const headingBullets = extractBlockingFindings(
      '**Blockers**\n\n- `a.mjs` — misses rollback.\n- `b.mjs` — drops upload.\n\n**Non-blocking**\n\n- nit',
    );
    expect(headingBullets).toHaveLength(2);

    // Negative controls: zero-count severity summary table, prose mentioning `[P1]` in backticks,
    // and summary table paired with explicit findings below (no double count).
    expect(
      extractBlockingFindings(
        '| Severity | Count |\n| --- | --- |\n| Critical | 0 |\n| Suggestion | 2 |',
      ),
    ).toEqual([]);
    expect(
      extractBlockingFindings(
        'A maintainer who asks for changes without a `[P1]` tag still has a review.',
      ),
    ).toEqual([]);
    expect(
      extractBlockingFindings(
        '| Severity | Count |\n| --- | --- |\n| Critical | 2 |\n\n1. **[Critical] Bug A**\n2. **[Critical] Bug B**',
      ),
    ).toHaveLength(2);
    // Standalone count-summary table with non-zero Critical count still falls back to 1 blocker.
    expect(
      extractBlockingFindings(
        '| Severity | Count |\n| --- | --- |\n| Critical | 2 |',
      ),
    ).toHaveLength(1);
    // Bold-wrapped emoji in a severity cell must still normalize cleanly.
    expect(
      extractBlockingFindings(
        '| Severity | Detail |\n| --- | --- |\n| **🔴 Critical** | Drops FIFOs |',
      ),
    ).toHaveLength(1);
    // Markdown link text `[P1](url)` and hidden HTML comments must not trigger blockers.
    expect(
      extractBlockingFindings(
        'See [P1](https://example.com/issue) for context.',
      ),
    ).toEqual([]);
    expect(
      extractBlockingFindings('<!-- [P1] hidden note -->\nLooks good.'),
    ).toEqual([]);
    // Mirrored bilingual <details><summary>中文说明</summary> deduplicates when
    // both sides carry positive identity evidence (shared ID or shared file),
    // while token-less / ID-less prose rows never collapse by position alone (R1-5).
    expect(
      extractBlockingFindings(
        '**Blockers**\n\n- R1-1: Bug A\n- R1-2: Bug B\n\n<details>\n<summary>中文说明</summary>\n\n**Blockers**\n\n- R1-1: 翻译 A\n- R1-2: 翻译 B\n\n</details>',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '**Blockers**\n\n- Bug A\n- Bug B\n\n<details>\n<summary>中文说明</summary>\n\n**Blockers**\n\n- 翻译 A\n- 翻译 B\n\n</details>',
      ),
    ).toHaveLength(4);
    expect(
      extractBlockingFindings(
        'Summary only.\n\n<details>\n<summary>中文说明</summary>\n\n1. **[P1] 仅写在折叠块里的阻塞项**\n\n</details>',
      ),
    ).toHaveLength(1);
    // Counterexamples: inline backtick `<!--` and unclosed `<!--` must never
    // swallow subsequent [P1] findings, and unclosed <details><summary>中文说明</summary>
    // must not swallow findings written later in the same comment.
    expect(
      extractBlockingFindings(
        'Verify `<!-- qwen-verify` header cannot be forged.\n\n1. **[P1] Real blocker after backtick HTML comment.**',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        'Note <!-- unclosed marker\n\n1. **[P1] Real blocker after unclosed HTML comment.**',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '1. **[P1] First blocker**\n\n<details><summary>中文说明</summary>\n\n2. **[P1] Second blocker after unclosed details**',
      ),
    ).toHaveLength(2);

    // Verify extractBlockingReviewItems assigns distinct finding 1..2 on both #18549 comments.
    const extracted = extractBlockingReviewItems(
      {
        threads: [],
        changeRequests: [],
        issueComments: [
          {
            author: 'wenshao',
            association: 'OWNER',
            url: 'https://github.com/QwenLM/qwen-code/pull/18549#issuecomment-7233760331',
            body: tableReviewBody,
          },
          {
            author: 'wenshao',
            association: 'OWNER',
            url: 'https://github.com/QwenLM/qwen-code/pull/18549#issuecomment-7231584332',
            body: multiP1Body,
          },
        ],
      },
      { coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18549 } },
    );
    expect(extracted.errors).toEqual([]);
    expect(
      extracted.items.map((item) => [
        item.url.split('#')[1],
        item.finding,
        item.findingCount,
      ]),
    ).toEqual([
      ['issuecomment-7233760331', 1, 2],
      ['issuecomment-7233760331', 2, 2],
      ['issuecomment-7231584332', 1, 2],
      ['issuecomment-7231584332', 2, 2],
    ]);
  });

  it('requires per-finding coverage for multi-P1 comments and enforces citations in both report.md and comment.md', () => {
    const multiUrl =
      'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7231584332';
    const reviewText = JSON.stringify({
      threads: [],
      changeRequests: [],
      issueComments: [
        {
          author: 'wenshao',
          association: 'OWNER',
          url: multiUrl,
          body: '1. **[P1] Shared start snapshot**\n2. **[P1] Missed mid-fetch push**',
        },
      ],
    });
    const baseReport = `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n\nVerified issuecomment-7231584332 findings 1 and 2.`;
    const validComment = `${baseReport}\n\n_— claude-opus-4-7 via Qwen Code /verify-pr (v0.29.0; skill 123456789abc)_`;

    // 1. A bare { url } without finding index cannot cover a multi-finding comment.
    const bareOnly = checkArtifacts({
      files: makePassingFiles({
        report: baseReport,
        comment: validComment,
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          reviewCoverage: [
            {
              url: multiUrl,
              status: 'not-reproduced',
              evidence: 'only checked finding 1',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(bareOnly.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/finding 1 of 2/),
        expect.stringMatching(/finding 2 of 2/),
      ]),
    );

    // 2. Covering finding 1 and marking finding 2 not-measured fails closed (and does NOT error as duplicate URL).
    const secondUnmeasured = checkArtifacts({
      files: makePassingFiles({
        report: baseReport,
        comment: validComment,
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          reviewCoverage: [
            {
              url: multiUrl,
              finding: 1,
              status: 'not-reproduced',
              evidence: 'per-round dirs isolated',
            },
            {
              url: multiUrl,
              finding: 2,
              status: 'not-measured',
              reason: 'pending push race probe',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(secondUnmeasured.errors.some((e) => e.includes('duplicate'))).toBe(
      false,
    );
    expect(secondUnmeasured.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/finding 2\) marked not-measured/),
      ]),
    );

    // 3. Covering both findings passes when BOTH report.md and comment.md cite the comment.
    const bothCoveredAssertions = JSON.stringify({
      pass: 10,
      fail: 0,
      total: 10,
      transform: 'none',
      reviewCoverage: [
        {
          url: multiUrl,
          finding: 1,
          status: 'not-reproduced',
          evidence: 'per-round dirs isolated',
        },
        {
          url: multiUrl,
          finding: 2,
          status: 'not-reproduced',
          evidence: 'post-pagination head recheck caught push',
        },
      ],
    });
    const bothPass = checkArtifacts({
      files: makePassingFiles({
        report: baseReport,
        comment: validComment,
        assertions: bothCoveredAssertions,
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(bothPass.errors).toEqual([]);

    // 4. Stripping the citation from comment.md while keeping it in report.md fails closed!
    const strippedComment = `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.\n\nSummary only.\n\n_— claude-opus-4-7 via Qwen Code /verify-pr (v0.29.0; skill 123456789abc)_`;
    const missingInComment = checkArtifacts({
      files: makePassingFiles({
        report: baseReport,
        comment: strippedComment,
        assertions: bothCoveredAssertions,
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(missingInComment.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /comment\.md does not reference verified blocking/,
        ),
      ]),
    );

    // 4b. Hiding the comment citation AND finding numbers inside an invisible HTML comment must not satisfy comment.md check.
    const htmlHiddenComment = `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.\n\n<!-- issuecomment-7231584332 findings 1 and 2 -->\n\n_— claude-opus-4-7 via Qwen Code /verify-pr (v0.29.0; skill 123456789abc)_`;
    const hiddenInComment = checkArtifacts({
      files: makePassingFiles({
        report: baseReport,
        comment: htmlHiddenComment,
        assertions: bothCoveredAssertions,
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
      reviewThreadsText: reviewText,
    });
    expect(hiddenInComment.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /comment\.md does not reference verified blocking/,
        ),
      ]),
    );

    // 5. Mixing bare and finding-indexed entries for the same URL fails closed.
    const mixed = checkArtifacts({
      files: makePassingFiles({
        report: baseReport,
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          reviewCoverage: [
            { url: multiUrl, status: 'not-reproduced', evidence: 'a' },
            {
              url: multiUrl,
              finding: 1,
              status: 'not-reproduced',
              evidence: 'b',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: COORDS,
    });
    expect(mixed.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/mixes bare and finding-indexed entries/),
      ]),
    );
  });

  it('blocks substituting another PR empty review snapshot via host context reviewSha256 and blocks merge-ready when reviewSha256 is null', () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'verify-pr-empty-replay-'));
    try {
      const cloneDir = join(baseDir, 'pr-clone');
      const roundDir = join(cloneDir, 'tmp', 'pr18581-verify-20261128-140000');
      const hostDir = join(baseDir, 'host-cache');
      const guardDir = join(baseDir, 'host-guard');
      mkdirSync(join(roundDir, 'evidence'), { recursive: true });
      mkdirSync(hostDir, { recursive: true });
      mkdirSync(guardDir, { recursive: true });

      const nonce = 'nonce-empty-replay-test';
      writeFileSync(join(roundDir, 'run.log'), `container-nonce: ${nonce}\n`);
      writeFileSync(join(roundDir, 'evidence', '01-ab.png'), 'png');
      writeFileSync(join(roundDir, 'verdict.txt'), 'merge-ready\n');
      writeFileSync(
        join(roundDir, 'report.md'),
        `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.\n`,
      );
      writeFileSync(
        join(roundDir, 'boundary.json'),
        JSON.stringify({
          mode: 'container',
          detail: 'docker node:22-bookworm',
        }),
      );
      writeFileSync(
        join(roundDir, 'boundary-gate.json'),
        JSON.stringify({
          gate: 'require-isolation',
          passed: true,
          at: new Date().toISOString(),
          signals: ['/.dockerenv'],
          observed: ['/.dockerenv'],
          credentialFree: true,
          uid: 1000,
          nonceSha256: sha256(nonce),
        }),
      );
      writeFileSync(
        join(roundDir, 'assertions.json'),
        JSON.stringify({ pass: 5, fail: 0, total: 5 }),
      );

      // PR A had an empty review snapshot; PR B actually has a P1 blocker.
      const emptyReviewText = `${JSON.stringify({ threads: [], changeRequests: [], issueComments: [], issueCommentCount: 0 }, null, 2)}\n`;
      const realReviewText = `${JSON.stringify(
        {
          threads: [],
          changeRequests: [],
          issueComments: [
            {
              author: 'wenshao',
              association: 'OWNER',
              url: 'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-7239376491',
              body: '1. **[P1] Real blocker on target PR**',
            },
          ],
          issueCommentCount: 1,
        },
        null,
        2,
      )}\n`;
      const emptyReviewPath = join(hostDir, 'other-pr-empty-review.json');
      writeFileSync(emptyReviewPath, emptyReviewText);
      const emptyReviewSha = sha256(emptyReviewText);
      const realReviewSha = sha256(realReviewText);

      // Host context for PR #18581 binds realReviewSha.
      const ctxText = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 18581,
        baseRefOid: BASE_OID,
        headRefOid: HEAD_OID,
        reviewSha256: realReviewSha,
        fidelityTriggerPaths: [],
        trustClassification: {
          prTrust: 'local-owner',
          executionClass: 'trusted-shared-kernel',
          headRefOid: HEAD_OID,
        },
      });
      const ctxPath = join(hostDir, 'pr.json');
      writeFileSync(ctxPath, ctxText);
      const ctxSha = sha256(ctxText);

      const nowIso = new Date().toISOString();
      const guardText = JSON.stringify({
        schema: GUARD_VERDICT_SCHEMA,
        clean: true,
        reasons: [],
        repo: 'QwenLM/qwen-code',
        pr: 18581,
        startHeadRefOid: HEAD_OID,
        nowHeadRefOid: HEAD_OID,
        startState: 'OPEN',
        nowState: 'OPEN',
        startCapturedAt: nowIso,
        nowCapturedAt: nowIso,
        comparedAt: nowIso,
      });
      const guardPath = join(guardDir, 'guard-verdict.json');
      writeFileSync(guardPath, guardText);
      const guardSha = sha256(guardText);

      // 1. Substituting PR A's empty snapshot + PR A's matching sha fails against PR B's bound context reviewSha256!
      const crossEmpty = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          ctxPath,
          '--context-sha256',
          ctxSha,
          '--context-root',
          cloneDir,
          '--require-guard',
          '--guard',
          guardPath,
          '--guard-sha256',
          guardSha,
          '--review-threads',
          emptyReviewPath,
          '--review-threads-sha256',
          emptyReviewSha,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(crossEmpty.status).toBe(1);
      expect(crossEmpty.stdout).toMatch(
        /does not match reviewSha256 recorded in the bound host --context snapshot/,
      );

      // 2. Omitting --review-threads entirely under --require-guard when context binds reviewSha256 fails closed!
      const droppedFlag = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          ctxPath,
          '--context-sha256',
          ctxSha,
          '--context-root',
          cloneDir,
          '--require-guard',
          '--guard',
          guardPath,
          '--guard-sha256',
          guardSha,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(droppedFlag.status).toBe(1);
      expect(droppedFlag.stdout).toMatch(
        /--require-guard requires --review-threads matching reviewSha256 recorded in the bound host --context snapshot/,
      );

      // 3. When prepare failed to fetch review state (reviewSha256: null), merge-ready is refused (inconclusive passes).
      const nullCtxText = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 18581,
        baseRefOid: BASE_OID,
        headRefOid: HEAD_OID,
        reviewSha256: null,
        trustClassification: {
          prTrust: 'local-owner',
          executionClass: 'trusted-shared-kernel',
          headRefOid: HEAD_OID,
        },
      });
      const nullCtxPath = join(hostDir, 'pr-null-review.json');
      writeFileSync(nullCtxPath, nullCtxText);
      const nullCtxSha = sha256(nullCtxText);

      const nullMergeReady = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          nullCtxPath,
          '--context-sha256',
          nullCtxSha,
          '--context-root',
          cloneDir,
          '--require-guard',
          '--guard',
          guardPath,
          '--guard-sha256',
          guardSha,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(nullMergeReady.status).toBe(1);
      expect(nullMergeReady.stdout).toMatch(
        /merge-ready is not allowed when host --context recorded reviewSha256=null/,
      );

      // Passing --review-threads under reviewSha256=null, without --context, or with a
      // --context missing reviewSha256 must all fail closed (R1-3 / R1-10).
      const reviewUnderNull = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          nullCtxPath,
          '--context-sha256',
          nullCtxSha,
          '--context-root',
          cloneDir,
          '--review-threads',
          emptyReviewPath,
          '--review-threads-sha256',
          emptyReviewSha,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(reviewUnderNull.status).toBe(1);
      expect(reviewUnderNull.stdout).toMatch(
        /bound host --context snapshot recorded reviewSha256=null/,
      );

      const reviewWithoutContext = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--review-threads',
          emptyReviewPath,
          '--review-threads-sha256',
          emptyReviewSha,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(reviewWithoutContext.status).toBe(1);
      expect(reviewWithoutContext.stdout).toMatch(
        /--review-threads requires a bound host --context snapshot/,
      );

      const noKeyCtxText = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 18581,
        baseRefOid: BASE_OID,
        headRefOid: HEAD_OID,
      });
      const noKeyCtxPath = join(hostDir, 'pr-no-review-key.json');
      writeFileSync(noKeyCtxPath, noKeyCtxText);
      const reviewMissingKey = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          noKeyCtxPath,
          '--context-sha256',
          sha256(noKeyCtxText),
          '--context-root',
          cloneDir,
          '--review-threads',
          emptyReviewPath,
          '--review-threads-sha256',
          emptyReviewSha,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(reviewMissingKey.status).toBe(1);
      expect(reviewMissingKey.stdout).toMatch(
        /--review-threads requires host --context .* to carry reviewSha256/,
      );

      writeFileSync(join(roundDir, 'verdict.txt'), 'inconclusive\n');
      writeFileSync(
        join(roundDir, 'report.md'),
        `PR #18581 (${HEAD_OID}) — **Verdict: inconclusive**\n\n## Methodology\n\n**Boundary.** Container.\n`,
      );
      const nullInconclusive = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          nullCtxPath,
          '--context-sha256',
          nullCtxSha,
          '--context-root',
          cloneDir,
          '--require-guard',
          '--guard',
          guardPath,
          '--guard-sha256',
          guardSha,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(nullInconclusive.status).toBe(0);
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('keeps blocker-list scope across indented continuation paragraphs/code blocks, preserves Severity|Findings description tables, keeps unique Chinese-fold findings, and enforces per-finding citations', () => {
    // 1. Indented continuation paragraph and indented fenced code block inside ### Blockers must not drop item 2.
    const blockersWithRepro = [
      '### Blockers',
      '',
      '1. First blocker title',
      '',
      '   Repro paragraph indented by three spaces.',
      '',
      '   ```bash',
      '   node scripts/verify-pr-check.mjs /tmp/demo',
      '   ```',
      '',
      '2. Second blocker title',
      '',
      '### Non-blocking',
      '',
      '1. Minor wording nit',
    ].join('\n');
    const listFindings = extractBlockingFindings(blockersWithRepro);
    expect(listFindings).toHaveLength(2);
    expect(listFindings[0].excerpt).toContain('First blocker title');
    expect(listFindings[1].excerpt).toContain('Second blocker title');

    // Quoted blocker list with empty `>` blank line + indented continuation also keeps both items.
    const quotedListFindings = extractBlockingFindings(
      '> ### Blockers\n>\n> 1. Quoted first\n>\n>    Indented continuation\n>\n> 2. Quoted second',
    );
    expect(quotedListFindings).toHaveLength(2);

    // 2. Severity | Findings table with prose descriptions + external [P1] keeps ALL 3 findings.
    const findingsColTable = [
      '| Severity | Findings |',
      '| --- | --- |',
      '| P1 | Drops FIFOs silently |',
      '| P1 | Splits hard links |',
      '',
      '- **[P1]** External third blocker outside the table.',
    ].join('\n');
    expect(extractBlockingFindings(findingsColTable)).toHaveLength(3);
    // Numeric zero count in a `Findings` column still skips as a summary row.
    expect(
      extractBlockingFindings(
        '| Severity | Findings |\n| --- | --- |\n| Critical | 0 |',
      ),
    ).toEqual([]);
    // Severity | Count | Description table with prose description column keeps every row.
    expect(
      extractBlockingFindings(
        '| Severity | Count | Description |\n| --- | --- | --- |\n| P1 | 1 | Drops xattrs |\n\n1. **[P1]** External finding.',
      ),
    ).toHaveLength(2);

    // 3. Extra independent P1 inside <details><summary>中文说明</summary> is preserved alongside the main P1.
    const extraInChineseFold = [
      '1. **[P1] `verify-pr-prepare.mjs` omits `containerUid`.**',
      '',
      '<details>',
      '<summary>中文说明</summary>',
      '',
      '1. **[P1] `verify-pr-prepare.mjs` 遗漏 `containerUid`。**',
      '2. **[P1] `verify-pr-check.mjs` 仅在中文补充区记录的独立阻塞项。**',
      '',
      '</details>',
    ].join('\n');
    const mergedExtra = extractBlockingFindings(extraInChineseFold);
    expect(mergedExtra).toHaveLength(2);
    expect(mergedExtra[1].excerpt).toContain('独立阻塞项');

    // Disjoint technical-token P1s (1 in EN, 1 different topic in 中文说明) are NOT falsely merged.
    const disjointBilingual = [
      '1. **[P1] `verify-pr-prepare.mjs` leaks nonce.**',
      '',
      '<details>',
      '<summary>中文说明</summary>',
      '',
      '1. **[P1] `verify-pr-guard.mjs` misses mid-fetch push.**',
      '',
      '</details>',
    ].join('\n');
    expect(extractBlockingFindings(disjointBilingual)).toHaveLength(2);

    // 4. Per-finding citation checks in both report.md and comment.md.
    const multiUrl =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7231584332';
    // Citing only "第 1 项" with the shared URL satisfies finding 1 but MUST NOT satisfy finding 2.
    const onlyFinding1Comment = `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.\n\n第 1 项已核实，见 ${multiUrl}。\n\n_— claude-opus-4-7 via Qwen Code /verify-pr (v0.29.0; skill 123456789abc)_`;
    expect(
      reportMentionsReviewFinding(onlyFinding1Comment, multiUrl, 1, 2),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(onlyFinding1Comment, multiUrl, 2, 2),
    ).toBe(false);

    // "finding 1/2" means finding 1 of 2 and MUST NOT satisfy finding 2.
    expect(
      reportMentionsReviewFinding(
        `Verified ${multiUrl} (finding 1/2).`,
        multiUrl,
        2,
        2,
      ),
    ).toBe(false);

    // Compact combined disclosure ("第 1、2 项" / "findings 1, 2" / "findings 1-2") satisfies both.
    const combinedChineseComment = `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.\n\n第 1、2 项均已核实，见 ${multiUrl}。\n\n_— claude-opus-4-7 via Qwen Code /verify-pr (v0.29.0; skill 123456789abc)_`;
    expect(
      reportMentionsReviewFinding(combinedChineseComment, multiUrl, 1, 2),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(combinedChineseComment, multiUrl, 2, 2),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Verified issuecomment-7231584332 (findings 1-2).`,
        multiUrl,
        2,
        2,
      ),
    ).toBe(true);

    // Cross-comment isolation: finding 2 mentioned for ANOTHER comment must NOT satisfy this comment.
    const crossCommentDoc = [
      '- Verified issuecomment-1111111 (findings 1 and 2).',
      '- Verified issuecomment-7231584332 (finding 1 only).',
    ].join('\n');
    expect(reportMentionsReviewFinding(crossCommentDoc, multiUrl, 1, 2)).toBe(
      true,
    );
    expect(reportMentionsReviewFinding(crossCommentDoc, multiUrl, 2, 2)).toBe(
      false,
    );
    // Same-line bare numeric comment IDs must also stay isolated per clause.
    expect(
      reportMentionsReviewFinding(
        'Verified 7239376491 (findings 1 and 2); 7231584332 (finding 1 only).',
        multiUrl,
        2,
        2,
      ),
    ).toBe(false);

    // End-to-end checkArtifacts: report.md cites both findings, comment.md cites only "第 1 项" -> fails closed!
    const reviewText = JSON.stringify({
      threads: [],
      changeRequests: [],
      issueComments: [
        {
          author: 'wenshao',
          association: 'OWNER',
          url: multiUrl,
          body: '1. **[P1] Shared start snapshot**\n2. **[P1] Missed mid-fetch push**',
        },
      ],
    });
    const fullAssertions = JSON.stringify({
      pass: 10,
      fail: 0,
      total: 10,
      transform: 'none',
      reviewCoverage: [
        {
          url: multiUrl,
          finding: 1,
          status: 'not-reproduced',
          evidence: 'per-round dirs isolated',
        },
        {
          url: multiUrl,
          finding: 2,
          status: 'not-reproduced',
          evidence: 'post-pagination head recheck caught push',
        },
      ],
    });
    const fullReport = `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n\nVerified ${multiUrl} (findings 1 and 2).`;

    const missingFinding2InComment = checkArtifacts({
      files: makePassingFiles({
        report: fullReport,
        comment: onlyFinding1Comment,
        assertions: fullAssertions,
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18609 },
      reviewThreadsText: reviewText,
    });
    expect(missingFinding2InComment.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /comment\.md does not reference verified blocking .*finding 2 of 2/,
        ),
      ]),
    );

    const bothDisclosedInComment = checkArtifacts({
      files: makePassingFiles({
        report: fullReport,
        comment: combinedChineseComment,
        assertions: fullAssertions,
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18609 },
      reviewThreadsText: reviewText,
    });
    expect(bothDisclosedInComment.errors).toEqual([]);
  });

  it('prevents merging differently numbered same-file bilingual findings, preserves descriptive tables with dash/zero counts, supports lazy list continuations, isolates period-separated same-line comments, and parses Oxford-comma enumerations', () => {
    // 1. Conflicting explicit item numbers (1 vs 2) mentioning the SAME file (`codec.ts`) must NOT merge.
    const sameFileDifferentNumbers = [
      '1. **[P1] `codec.ts` drops notes on export.**',
      '',
      '<details>',
      '<summary>中文说明</summary>',
      '',
      '2. **[P1] `codec.ts` 重试导入会重复创建订单。**',
      '',
      '</details>',
    ].join('\n');
    expect(extractBlockingFindings(sameFileDifferentNumbers)).toHaveLength(2);

    // Conflicting explicit finding IDs (R2-F1 vs R2-F2) mentioning the same file must NOT merge either.
    const conflictingFindingIds = [
      '1. **[P1] R2-F1 `codec.ts` drops notes on export.**',
      '',
      '<details>',
      '<summary>中文说明</summary>',
      '',
      '1. **[P1] R2-F2 `codec.ts` 重试导入会重复创建订单。**',
      '',
      '</details>',
    ].join('\n');
    expect(extractBlockingFindings(conflictingFindingIds)).toHaveLength(2);

    // 2. Severity | Count | Description tables with Count = "—" or "0" MUST keep rows with descriptions or inline [P1].
    const dashCountTable = [
      '| Severity | Count | Description |',
      '| --- | --- | --- |',
      '| P1 | — | [P1] 重新打开发票会创建重复记录 |',
    ].join('\n');
    expect(extractBlockingFindings(dashCountTable)).toHaveLength(1);

    const zeroCountWithDescriptionTable = [
      '| Severity | Count | Description |',
      '| --- | --- | --- |',
      '| P1 | 0 | 输入两张发票，导出零行 |',
    ].join('\n');
    expect(extractBlockingFindings(zeroCountWithDescriptionTable)).toHaveLength(
      1,
    );

    // Pure 2-column zero-count summary table with NO description column still skips cleanly.
    expect(
      extractBlockingFindings(
        '| Severity | Count |\n| --- | --- |\n| P1 | 0 |\n| Critical | — |',
      ),
    ).toEqual([]);

    // 3. CommonMark lazy paragraph continuation (zero-indent line wrap with no blank line) keeps item 2 under ### Blockers.
    const lazyContinuationList = [
      '### Blockers',
      '',
      '1. First blocker title wraps onto',
      'the next line with zero indentation.',
      '2. Second blocker title',
    ].join('\n');
    const lazyFindings = extractBlockingFindings(lazyContinuationList);
    expect(lazyFindings).toHaveLength(2);
    expect(lazyFindings[0].excerpt).toContain('First blocker title');
    expect(lazyFindings[1].excerpt).toContain('Second blocker title');

    // Paragraph-interrupting ATX heading terminates ### Blockers, while a
    // column-0 quote line inside the section (quoting item 1's error log)
    // keeps following list items inside the section (R1-1).
    const interruptedByHeading = [
      '### Blockers',
      '1. Real blocker',
      '### Non-blocking',
      '1. Minor nit',
    ].join('\n');
    expect(extractBlockingFindings(interruptedByHeading)).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '### Blockers\n1. Real blocker\n> error log for item 1\n2. Second blocker',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '### Blockers\n1. Real blocker\n> trailing quote only',
      ),
    ).toHaveLength(1);

    // 4. Period-separated, comma-separated, and punctuation-free same-line comments must NOT borrow finding numbers.
    const urlA =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7240861153';
    const urlB =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7241663536';

    const periodLine = `${urlA} findings 1 and 2. ${urlB} finding 1.`;
    expect(reportMentionsReviewFinding(periodLine, urlA, 1, 2)).toBe(true);
    expect(reportMentionsReviewFinding(periodLine, urlA, 2, 2)).toBe(true);
    expect(reportMentionsReviewFinding(periodLine, urlB, 1, 2)).toBe(true);
    expect(reportMentionsReviewFinding(periodLine, urlB, 2, 2)).toBe(false);

    // Mixed-order period-separated sentences (findings-first then anchor-first) require sentence splitting.
    const mixedOrderPeriod = `Findings 1 and 2 of ${urlA}. ${urlB} finding 1.`;
    expect(reportMentionsReviewFinding(mixedOrderPeriod, urlB, 1, 2)).toBe(
      true,
    );
    expect(reportMentionsReviewFinding(mixedOrderPeriod, urlB, 2, 2)).toBe(
      false,
    );

    // Oxford-comma enumeration on A followed by comma + B finding 1 keeps all 3 for A and only 1 for B!
    const oxfordAndB = `${urlA} findings 1, 2, and 3, and ${urlB} finding 1.`;
    expect(reportMentionsReviewFinding(oxfordAndB, urlA, 1, 3)).toBe(true);
    expect(reportMentionsReviewFinding(oxfordAndB, urlA, 2, 3)).toBe(true);
    expect(reportMentionsReviewFinding(oxfordAndB, urlA, 3, 3)).toBe(true);
    expect(reportMentionsReviewFinding(oxfordAndB, urlB, 1, 2)).toBe(true);
    expect(reportMentionsReviewFinding(oxfordAndB, urlB, 2, 2)).toBe(false);

    // Punctuation-free same-line `A findings 1 and 2 B` must NOT lend A's findings to B.
    const bareAdjacent = `${urlA} findings 1 and 2 ${urlB}`;
    expect(reportMentionsReviewFinding(bareAdjacent, urlB, 1, 2)).toBe(false);
    expect(reportMentionsReviewFinding(bareAdjacent, urlB, 2, 2)).toBe(false);

    // 5. Oxford-comma English and Chinese enumerations cover all listed items.
    expect(
      reportMentionsReviewFinding(
        `Verified ${urlB} (findings 1, 2, and 3).`,
        urlB,
        3,
        3,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Verified ${urlB} (findings 1, 2, & 3).`,
        urlB,
        3,
        3,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `已核实 ${urlB}（第 1、2、和 3 项）。`,
        urlB,
        3,
        3,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Verified ${urlB} (#1, #2, and #3).`,
        urlB,
        3,
        3,
      ),
    ).toBe(true);
  });

  it('addresses all 5 #7242507211 findings and all 14 R1-1 Markdown extraction entrances (table-driven)', () => {
    // 7242507211 #1: Repo ledger IDs R1-1 vs R1-2 citing the same file (`codec.ts`) must NOT merge.
    expect(
      extractBlockingFindings(
        '**[Critical]** R1-1: `codec.ts` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[Critical]** R1-2: `codec.ts` 重试导入会重复创建订单。\n\n</details>',
      ),
    ).toHaveLength(2);

    // 7242507211 #2: CommonMark lazy continuation inside a blockquoted blocker list keeps item 2.
    expect(
      extractBlockingFindings(
        '> ### Blockers\n>\n> 1. Export loses notes\nwhen there is a blank line.\n> 2. Retry creates duplicate orders.',
      ),
    ).toHaveLength(2);

    // 7242507211 #4: Pure count table `| Severity | Count |` with `| [P1] | 0 |` yields 0 items.
    expect(
      extractBlockingFindings(
        '| Severity | Count |\n| --- | --- |\n| [P1] | 0 |',
      ),
    ).toEqual([]);

    // 7242507211 #3 & #5: Atomic Markdown link labels `[finding 2](urlB)` and
    // two parallel English findings-first clauses separated by `, and`.
    const urlA =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7240861153';
    const urlB =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7241663536';
    const linkOverlap = `[review A](${urlA}) finding 1 and [finding 2](${urlB})`;
    expect(reportMentionsReviewFinding(linkOverlap, urlA, 1, 2)).toBe(true);
    expect(reportMentionsReviewFinding(linkOverlap, urlA, 2, 2)).toBe(false);
    expect(reportMentionsReviewFinding(linkOverlap, urlB, 2, 2)).toBe(true);

    const parallelFindingsFirst = `findings 1, 2, and 3 of [review A](${urlA}), and findings 1, 2, and 3 of [review B](${urlB})`;
    for (const k of [1, 2, 3]) {
      expect(
        reportMentionsReviewFinding(parallelFindingsFirst, urlA, k, 3),
      ).toBe(true);
      expect(
        reportMentionsReviewFinding(parallelFindingsFirst, urlB, k, 3),
      ).toBe(true);
    }

    // All 14 R1-1 extraction entrances (table-driven).
    const r1Entrances = [
      ['**Severity:** P1 — hard-link loss on derive', 1],
      ['| 影响 | 描述 |\n|---|---|\n| P1 | 派生镜像会静默丢失源文件 |', 1],
      ['### Blockers (2)\n- a\n- b', 2],
      ['**Blockers:** None', 0],
      ['### **P1** text without separator', 1],
      ['| Severity | Detail |\n|---|---|\n| P1 (critical) | Drops FIFO |', 1],
      ['### Blockers\n\nTwo issues block merge:\n\n- bug a\n- bug b', 2],
      ['### Blockers\n\n1. First bug\n> quoted error line\n2. Second bug', 2],
      [
        '1. **[P1] `a.ts` `exportNotes` drops notes.**\n\n<details>\n<summary>中文说明</summary>\n\n1. **[P1] `a.ts` `exportNotes` 丢备注。**\n<details><summary>note</summary>x</details>\n\n</details>\n\n2. **[P1] `b.ts` leaks token.**',
        2,
      ],
      [
        '### Blockers\n\n- Top blocker\n\t- Tab-indented detail\n- Second blocker',
        2,
      ],
      ['### Blockers\n\n1. None', 0],
      [
        '### Blockers\n\n| Severity | Detail |\n|---|---|\n| P1 | Drops FIFO |',
        1,
      ],
      [
        '<!--\n```bash\n-->\n\n1. **[P1] Visible blocker after comment containing fence.**',
        1,
      ],
      [
        '> 1. **[P1] `a.ts` `exportNotes` drops notes.**\n>\n> <details>\n> <summary>中文说明</summary>\n>\n> 1. **[P1] `a.ts` `exportNotes` 丢备注。**\n>\n> </details>',
        1,
      ],
      // F1 & F2 from #issuecomment-7249902524: CommonMark 4-space/tab indented
      // code blocks are excluded without breaking paragraph lazy continuations
      // or nested list items, and `Priority:` / `优先级:` matches `Severity:`.
      ['Pasted log:\n\n    [P1] an indented code-block line\n\nAll good.', 0],
      ['> Pasted log:\n>\n>     [P1] quoted indented code\n>\n> Done.', 0],
      ['Pasted log:\n\n\t[P1] a tab-indented code-block line\n\nAll good.', 0],
      ['    [P1] indented code at document start', 0],
      ['- Note\n\n      [P1] 6-space indented code inside list item', 0],
      [
        '- Note\n\n```bash\necho hi\n```\n\n    [P1] indented code after closing fence',
        0,
      ],
      [
        'Please fix\n    [P1] indented lazy paragraph continuation stays visible',
        1,
      ],
      [
        '- Outer\n  - Inner\n    - **[P1] Real nested 4-space list blocker**',
        1,
      ],
      ['**Priority:** P1 — something broke', 1],
      ['Priority: Critical — data loss', 1],
      ['**优先级**：P1 — 派生镜像丢失文件', 1],
      ['**Priority:** P2 — minor nit', 0],
      ['This is high priority for P1 teams.', 0],
      // F1, F2, and M2 from #issuecomment-7250676117:
      // 7 additional severity spellings + negative controls.
      ['**P1** export drops notes', 1],
      ['**P1.** export drops notes', 1],
      ['1. Ｐ１ 某个问题', 1],
      ['**Priority** P1 something broke', 1],
      ['**优先级** P1 某个问题', 1],
      ['- P1 something broke', 1],
      ['1. P1（紧急）某个问题', 1],
      ['- Critical paths in the runtime should be fast.', 0],
      ['**Priority** P2 something minor', 0],
      ['- P2 minor nit', 0],
      ['1. Ｐ２ 某个小问题', 0],
      // F2: follow-up status table fixed rows are skipped while open/reopened rows stay gated.
      [
        '| # | Previous finding | Severity | At `9a77864b` | Evidence |\n| --- | --- | --- | --- | --- |\n| P-F1 | Table cell invisible | P1 | **fixed** (prev round) | verified |\n| P-F2 | Multi-finding collapse | P1 | **open** | still repros |',
        1,
      ],
      // F2 + M5 witnesses: with two `At <oid>` columns the deciding column is the
      // one naming the round's verified head, in EITHER column order, and all
      // terminal status states (`fixed`, `superseded`, `declined-with-rationale`,
      // `已修复`, `已取代`) skip cleanly while `open`, `reopened`, `worsened`, and
      // `not-measured` stay blocking.
      [
        '| # | Finding | Severity | At `d4d6ebd` | At `9a77864b` |\n| --- | --- | --- | --- | --- |\n| F1 | Regression | P1 | **fixed** | **reopened** |',
        1,
        { verifiedHead: '9a77864bb4c04e0f4bb1c7fbc4a1e0d3f4a5b6c7' },
      ],
      [
        '| # | Finding | Severity | At `d4d6ebd` | At `9a77864b` |\n| --- | --- | --- | --- | --- |\n| F1 | Fixed now | P1 | **open** | **fixed** |',
        0,
        { verifiedHead: '9a77864bb4c04e0f4bb1c7fbc4a1e0d3f4a5b6c7' },
      ],
      // #7252411732 #2: the head's `reopened` status must win even when its column
      // sits LEFT of the parent commit's `fixed`, and swapping the columns (with
      // each status travelling with its own SHA) must not change the outcome.
      [
        '| # | Previous finding | Severity | At `420f5075d1` | At `3511b654ee` |\n| --- | --- | --- | --- | --- |\n| R-1 | Reopened at head | P1 | **reopened** | **fixed** |',
        1,
        { verifiedHead: '420f5075d1be857dd1dca6204128ebf420404017' },
      ],
      [
        '| # | Previous finding | Severity | At `3511b654ee` | At `420f5075d1` |\n| --- | --- | --- | --- | --- |\n| R-1 | Reopened at head | P1 | **fixed** | **reopened** |',
        1,
        { verifiedHead: '420f5075d1be857dd1dca6204128ebf420404017' },
      ],
      [
        '| # | Previous finding | Severity | At `420f5075d1` | At `3511b654ee` |\n| --- | --- | --- | --- | --- |\n| R-1 | Fixed on both | P1 | **fixed** | **fixed** |',
        0,
        { verifiedHead: '420f5075d1be857dd1dca6204128ebf420404017' },
      ],
      // Head binding is fail-closed: an unbound round, a head absent from every
      // column, and a head quoted twice all require EVERY `At <oid>` terminal.
      [
        '| # | Previous finding | Severity | At `3511b654ee` | At `420f5075d1` |\n| --- | --- | --- | --- | --- |\n| R-1 | Fixed now | P1 | **open** | **fixed** |',
        1,
      ],
      [
        '| # | Previous finding | Severity | At `3511b654ee` | At `420f5075d1` |\n| --- | --- | --- | --- | --- |\n| R-1 | Fixed now | P1 | **open** | **fixed** |',
        1,
        { verifiedHead: '9a77864bb4c04e0f4bb1c7fbc4a1e0d3f4a5b6c7' },
      ],
      [
        '| # | Previous finding | Severity | At `420f5075` | At `420f5075d1` |\n| --- | --- | --- | --- | --- |\n| R-1 | Ambiguous head | P1 | **open** | **fixed** |',
        1,
        { verifiedHead: '420f5075d1be857dd1dca6204128ebf420404017' },
      ],
      [
        '| # | Previous finding | Severity | At `420f5075d1` |\n| --- | --- | --- | --- |\n| R-1 | Single head column | P1 | **fixed** |',
        0,
        { verifiedHead: '420f5075d1be857dd1dca6204128ebf420404017' },
      ],
      // A lone column naming an older commit still decides: there is no column
      // order to disambiguate, and re-gating it would turn every historical
      // status table into permanent debt once the head advances.
      [
        '| # | Previous finding | Severity | At `3511b654ee` |\n| --- | --- | --- | --- |\n| R-1 | Fixed at parent | P1 | **fixed** |',
        0,
        { verifiedHead: '420f5075d1be857dd1dca6204128ebf420404017' },
      ],
      [
        '| # | Previous finding | Severity | At `3511b654ee` |\n| --- | --- | --- | --- |\n| R-1 | Reopened at parent | P1 | **reopened** |',
        1,
        { verifiedHead: '420f5075d1be857dd1dca6204128ebf420404017' },
      ],
      [
        '| # | Previous finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | Fixed blocker | P1 | **fixed** |\n| F2 | Resolved blocker | P1 | **已修复**（上一轮） |\n| F3 | Superseded blocker | P1 | **superseded** |\n| F4 | Declined blocker | P1 | **declined-with-rationale** |\n| F5 | Replaced blocker | P1 | 已取代 |',
        0,
      ],
      [
        '| # | Previous finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | Still unmeasured | P1 | **not-measured** |\n| F2 | Worsened | P1 | **worsened** |',
        2,
      ],
      // Isolated disposition-table disjunct witnesses:
      // 1) `hasDispositionStatusHeader` only (no `Previous finding` column, no section heading).
      [
        '| Finding | Severity | Disposition |\n| --- | --- | --- |\n| Fixed blocker | P1 | **fixed** |\n| Open blocker | P1 | **open** |',
        1,
      ],
      // Bare `Resolution` alone is NOT a disposition confirmation (DNS/Promise/module
      // resolution tables use `resolved`), whereas `Review resolution` is.
      [
        'Note: `Resolution` is the DNS resolution result.\n\n| Domain | Resolution | Severity | Finding |\n| --- | --- | --- | --- |\n| api.internal | resolved | P1 | Stale DNS entry keeps routing traffic to drained pod. |',
        1,
      ],
      [
        '| Finding | Severity | Review resolution |\n| --- | --- | --- |\n| Fixed blocker | P1 | **resolved** |',
        0,
      ],
      // 2) `inPreviousFindingSection` only (kills M53): ATX & Setext section headings
      // enable exemption on plain `Status`, while unrelated headings containing
      // "previous round" or a subsequent heading/`---` never enable or reset it.
      [
        '## Previous-finding statuses\n\n| Finding | Severity | Status |\n| --- | --- | --- |\n| Old bug | P1 | **fixed** |\n| Still broken | P1 | **open** |',
        1,
      ],
      [
        'Previous-finding statuses\n---\n\n| Finding | Severity | Status |\n| --- | --- | --- |\n| Old bug | P1 | **fixed** |',
        0,
      ],
      [
        '## Previous round statuses (verified head `40cb9fb2`)\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | Old bug | P1 | **fixed** |',
        0,
      ],
      [
        '### Bug in previous round status cleanup\n\n| Finding | Severity | Status |\n| --- | --- | --- |\n| New bug | P1 | fixed |',
        1,
      ],
      [
        '## Previous-finding statuses\n\n| Finding | Severity | Status |\n| --- | --- | --- |\n| Old bug | P1 | **fixed** |\n\n### New findings\n\n| Finding | Severity | Status |\n| --- | --- | --- |\n| Billing bug | P1 | fixed |',
        1,
      ],
      [
        '## Previous-finding statuses\n\n| Finding | Severity | Status |\n| --- | --- | --- |\n| Old bug | P1 | **fixed** |\n\n---\n\n| Finding | Severity | Status |\n| --- | --- | --- |\n| Billing bug | P1 | fixed |',
        1,
      ],
      [
        '> ## Previous-finding statuses\n>\n> | Finding | Severity | Status |\n> | --- | --- | --- |\n> | Old bug | P1 | **fixed** |\n\n| Finding | Severity | Status |\n| --- | --- | --- |\n| New billing bug | P1 | fixed |',
        1,
      ],
      // F3 (D-2): an open general `Status` column cannot be masked by a later
      // `At <oid>` column, while matching terminal values or blank placeholder `—`
      // stay exempt, and a blank newer `At <oid>` stays fail-closed.
      [
        '| # | Finding | Severity | Status | At `9a77864b` |\n| --- | --- | --- | --- | --- |\n| F1 | Regression | P1 | **open** | **fixed** |',
        1,
      ],
      [
        '| # | Finding | Severity | Status | At `9a77864b` |\n| --- | --- | --- | --- | --- |\n| F1 | Reopened | P1 | **fixed** | **reopened** |',
        1,
      ],
      [
        '| # | Finding | Severity | Status | At `9a77864b` |\n| --- | --- | --- | --- | --- |\n| F1 | Fixed both | P1 | **fixed** | **fixed** |\n| F2 | Placeholder | P1 | — | **fixed** |',
        0,
      ],
      [
        '| # | Finding | Severity | At `d4d6ebd` | At `9a77864b` |\n| --- | --- | --- | --- | --- |\n| F1 | Unmeasured at head | P1 | **fixed** | — |',
        1,
      ],
      [
        '| # | Previous finding | Severity | Status | Resolution |\n| --- | --- | --- | --- | --- |\n| F1 | Contradictory | P1 | **open** | **fixed** |\n| F2 | Consistent | P1 | **resolved** | **fixed** |',
        1,
      ],
      // F3 + F2 (D-1) + negative controls: bare `### P1 ...`, dot siblings
      // (`### P1. ...`, `- P1. ...`, `1. P1. ...`, `> ### P0. ...`), and CJK
      // enumeration comma (`- P1、...`) match while `P1.2` / `P1.0` / `P2.` /
      // `### Critical paths ...` stay 0.
      ['### P1 total outage', 1],
      ['## P0 data loss on resume', 1],
      ['### P1. total outage', 1],
      ['- P1. something broke', 1],
      ['1. P1. something broke', 1],
      ['> ### P0. data loss on resume', 1],
      ['- P1、导出丢备注', 1],
      ['### P1、总中断', 1],
      ['### P1.2 release notes', 0],
      ['- P1.0 baseline', 0],
      ['### P2. minor nit', 0],
      // Under R1-1 default-blocking, `Critical.` followed by text is a severity
      // label (blocking `Critical. Path traversal...`), while compound-noun
      // `### Critical paths in the runtime` without a period stays 0.
      ['### Critical. paths in the runtime', 1],
      ['### P1.', 0],
      ['### Critical paths in the runtime', 0],
      // F2 intentional fail-closed tradeoff pinned explicitly:
      ['**Critical** thinking is required for this change.', 1],
      ['- P1 is the top priority for this team.', 1],
      // M2 & M10 witnesses: annotated Priority/优先级 cells and fullwidth `| Ｐ１ |` table cells.
      ['| Priority | Item |\n| --- | --- |\n| P1 (critical) | broken |', 1],
      ['| 优先级 | 问题 |\n| --- | --- |\n| P1（严重） | 丢失文件 |', 1],
      ['| Priority | Detail |\n| --- | --- |\n| Ｐ１ | 丢失文件 |', 1],
      // #7251653766 #1 & #7251880752 #2 (F1): business-domain `Status` tables
      // (even with generic `#`, `ID`, `No.`, `编号` columns) and bare domain
      // values like `declined`/`verified`/`fixed`/`resolved` must NEVER be
      // skipped as historical finding-disposition rows, and any row with an
      // explicit inline `[P1]` stays blocking.
      [
        'Note: `Status` is returned by the payment service.\n\n| Severity | Status | Finding |\n| --- | --- | --- |\n| P1 | declined | [P1] Retrying a declined payment charges the customer twice. |',
        1,
      ],
      [
        '| Severity | Status | Finding |\n| --- | --- | --- |\n| P1 | fixed | Fixed-rate billing charges twice when tax is zero. |',
        1,
      ],
      [
        'Note: `Status` is the account state.\n\n| ID | Status | Severity | Finding |\n| --- | --- | --- | --- |\n| acct-42 | verified | P1 | An email change is discarded when the user signs in again. |',
        1,
      ],
      [
        '| ID | Status | Severity | Finding |\n| --- | --- | --- | --- |\n| F1 | verified | P1 | Feature flag F1 drops audit events on reload. |',
        1,
      ],
      [
        '| # | Severity | Status | Finding |\n| --- | --- | --- | --- |\n| 1 | P1 | fixed | Retry loop in the payment service. |',
        1,
      ],
      [
        '| ID | Severity | Status | Finding |\n| --- | --- | --- | --- |\n| 101 | P1 | resolved | Retry loop in the payment service. |',
        1,
      ],
      [
        '| No. | Severity | Status | Finding |\n| --- | --- | --- | --- |\n| 1 | P1 | verified | Retry loop in the payment service. |',
        1,
      ],
      [
        '| 编号 | 严重度 | 状态 | 发现 |\n| --- | --- | --- | --- |\n| 1 | P1 | 已修复 | 支付服务重试循环。 |',
        1,
      ],
      [
        '| # | Previous finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | Payment retry | P1 | declined |',
        1,
      ],
      [
        '| # | Previous finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | [P1] Explicit inline blocker | P1 | **fixed** |',
        1,
      ],
      // #7251653766 #2 & #7251880752 #1 (F0): body cross-references (`另见 R1-1` /
      // `see R1-1`) must NEVER mask conflicting leading finding IDs (`R1-1` vs
      // `R1-2`), and table finding-ID columns in ANY position (e.g. col 3) must
      // be read via header metadata while cross-reference columns (`Related`)
      // never spoof row identity.
      [
        '**[Critical]** R1-1: `codec.ts` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[Critical]** R1-2: `codec.ts` 重试时重复创建订单（另见 R1-1）。\n\n</details>',
        2,
      ],
      [
        '**[Critical]** R1-1：`codec.ts` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[Critical]** R1-2：`codec.ts` 重试时重复创建订单（另见 R1-1）。\n\n</details>',
        2,
      ],
      [
        '**[P1] R1-1:** `codec.ts` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1] R1-2:** `codec.ts` 重试时重复创建订单（另见 R1-1）。\n\n</details>',
        2,
      ],
      [
        '`[P1]` R1-1: `codec.ts` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n`[P1]` R1-2: `codec.ts` 重试时重复创建订单（另见 R1-1）。\n\n</details>',
        2,
      ],
      [
        '**[Critical]** R1-1: `codec.ts` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[Critical]** R1-1: `codec.ts` 导出时丢备注。\n\n</details>',
        1,
      ],
      [
        '**[Critical]** R1-1: `alpha.ts` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n- **[Critical]** `beta.ts` 重试时重复创建订单（另见 R1-1）。\n\n</details>',
        2,
      ],
      [
        '| Severity | File | Finding ID | Finding |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | R1-1 | Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| Severity | File | Finding ID | Finding |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | R1-2 | 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Severity | File | Finding ID | Finding |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | R1-1 | Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| Severity | File | Finding ID | Finding |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | R1-1 | 导出时丢失备注。 |\n\n</details>',
        1,
      ],
      [
        '| Severity | File | Finding ID | Finding |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | BUG-1 | Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 文件 | 发现编号 | 发现 |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | BUG-2 | 重试导入会重复创建订单（另见 BUG-1）。 |\n\n</details>',
        2,
      ],
      [
        '| Severity | File | # | Finding |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | [R1-1](https://github.com/QwenLM/qwen-code/pull/18609#discussion_r1) | Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 文件 | 编号 | 发现 |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | [R1-2](https://github.com/QwenLM/qwen-code/pull/18609#discussion_r2) | 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Severity | File | Finding |\n| --- | --- | --- |\n| P1 | `codec.ts` | R1-1: Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| Severity | File | Finding |\n| --- | --- | --- |\n| P1 | `codec.ts` | R1-2: 重试导入会重复创建订单（另见 R1-1）。 |\n\n</details>',
        2,
      ],
      [
        '| Severity | File | Related | Finding |\n| --- | --- | --- | --- |\n| P1 | `alpha.ts` | R1-1 | Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| Severity | File | Related | Finding |\n| --- | --- | --- | --- |\n| P1 | `beta.ts` | R1-1 | 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Notes | Severity | File | Finding ID | Finding |\n| --- | --- | --- | --- | --- |\n| R1-1 | P1 | `codec.ts` | R1-1 (carry) | Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| Notes | 严重度 | 文件 | Finding-ID | 发现 |\n| --- | --- | --- | --- | --- |\n| R1-1 | P1 | `codec.ts` | R1-2 (carry) | 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Notes | Severity | File | # | Finding |\n| --- | --- | --- | --- | --- |\n| R1-1 | P1 | `codec.ts` | R1-1 (carry) | Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| Notes | 严重度 | 文件 | 编号 | 发现 |\n| --- | --- | --- | --- | --- |\n| R1-1 | P1 | `codec.ts` | R1-2 (carry) | 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Severity | File | ID | Finding |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | BUG-1 | Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 文件 | ID | 发现 |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | BUG-2 | 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      // #7252411732 #1: a business identifier in a generic `ID` column must never
      // outrank the canonical finding id leading the description, and a numbered
      // ID column (`#`/`ID`/`Finding ID`) makes rows `1` and `2` distinct findings
      // while two languages both numbering the same item `1` still merge.
      [
        '| Severity | Finding | ID |\n| --- | --- | --- |\n| P1 | R1-1: Export omits the invoice notes. | acct-42 |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 发现 | ID |\n| --- | --- | --- |\n| P1 | R1-2: 重试导入会重复创建订单。 | acct-42 |\n\n</details>',
        2,
      ],
      [
        '| Severity | Finding | ID |\n| --- | --- | --- |\n| P1 | R1-1: Export omits the invoice notes. | acct-42 |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 发现 | ID |\n| --- | --- | --- |\n| P1 | R1-1: 导出时漏掉发票备注。 | acct-42 |\n\n</details>',
        1,
      ],
      [
        '| Severity | Finding | Account ID |\n| --- | --- | --- |\n| P1 | R1-1: Export omits the invoice notes. | acct-42 |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 发现 | Account ID |\n| --- | --- | --- |\n| P1 | R1-2: 重试导入会重复创建订单。 | acct-42 |\n\n</details>',
        2,
      ],
      [
        '| # | Severity | Finding |\n| --- | --- | --- |\n| 1 | P1 | `codec.ts` export omits the invoice notes. |\n| 2 | P1 | `codec.ts` retry import creates a duplicate order. |',
        2,
      ],
      [
        '| # | Severity | Finding |\n| --- | --- | --- |\n| 1 | P1 | `codec.ts` `exportNotes` omits the invoice notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| 1 | P1 | `codec.ts` `exportNotes` 导出时漏掉发票备注。 |\n\n</details>',
        1,
      ],
      [
        '| # | Severity | Finding |\n| --- | --- | --- |\n| 1 | P1 | `codec.ts` export omits the invoice notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| 2 | P1 | `codec.ts` 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Finding ID | Severity | Finding |\n| --- | --- | --- |\n| 1 | P1 | `codec.ts` export omits the invoice notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 发现编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| 2 | P1 | `codec.ts` 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      // Item numbers are compared numerically in both column kinds, so `01` and
      // `1` name the same item across languages.
      [
        '| Finding ID | Severity | Finding |\n| --- | --- | --- |\n| 01 | P1 | `codec.ts` `exportNotes` omits the invoice notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 发现编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| 1 | P1 | `codec.ts` `exportNotes` 导出时漏掉发票备注。 |\n\n</details>',
        1,
      ],
      [
        '| # | Severity | Finding |\n| --- | --- | --- |\n| 01 | P1 | `codec.ts` `exportNotes` omits the invoice notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| 1 | P1 | `codec.ts` `exportNotes` 导出时漏掉发票备注。 |\n\n</details>',
        1,
      ],
      // A canonical id in the ID column still outranks a different id leading the
      // description, and a business `ID` value never becomes a pairing token.
      [
        '| ID | Severity | Finding |\n| --- | --- | --- |\n| R1-1 | P1 | R1-2: `codec.ts` export omits the invoice notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| R1-1 | P1 | R1-2: `codec.ts` 导出时漏掉发票备注。 |\n\n</details>',
        1,
      ],
      // Identity is compared per source in BOTH directions: a shared annotation
      // must not merge rows whose explicit `Finding ID` cells differ, and a shared
      // explicit id must not merge rows whose descriptions lead different ids.
      [
        '| Notes | Severity | File | Finding ID | Finding |\n| --- | --- | --- | --- | --- |\n| R1-1 | P1 | `codec.ts` | BUG-1 | Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| Notes | 严重度 | 文件 | 发现编号 | 发现 |\n| --- | --- | --- | --- | --- |\n| R1-1 | P1 | `codec.ts` | BUG-2 | 重试导入重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Severity | File | Finding ID | Finding |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | BUG-1 | R1-1: Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 文件 | 发现编号 | 发现 |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | BUG-1 | R1-2: 重试导入重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Severity | File | Finding ID | Finding |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | BUG-1 | R1-1: Export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 文件 | 发现编号 | 发现 |\n| --- | --- | --- | --- |\n| P1 | `codec.ts` | BUG-1 | R1-1: 导出时丢备注。 |\n\n</details>',
        1,
      ],
      // #7252840164 #1: a shared prior-finding column (`Prior finding`/`历史发现`
      // = `R1-8`) is a historical reference, never the row's own identity and
      // never a pairing token, and current ids in differently named columns
      // (`Finding ID` vs `编号`) are still compared with each other.
      [
        '| Finding ID | Prior finding | Severity | Finding |\n| --- | --- | --- | --- |\n| BUG-1 | R1-8 | P1 | `export.ts` drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 历史发现 | 严重度 | 发现 |\n| --- | --- | --- | --- |\n| BUG-2 | R1-8 | P1 | `import.ts` 重试生成重复订单。 |\n\n</details>',
        2,
      ],
      [
        '| Finding ID | Prior finding | Severity | Finding |\n| --- | --- | --- | --- |\n| BUG-1 | R1-8 | P1 | `export.ts` drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 历史发现 | 严重度 | 发现 |\n| --- | --- | --- | --- |\n| BUG-1 | R1-8 | P1 | `export.ts` 导出丢备注。 |\n\n</details>',
        1,
      ],
      [
        '| Finding ID | Prior finding | Severity | Finding |\n| --- | --- | --- | --- |\n| BUG-1 | R1-8 | P1 | R1-9: `export.ts` drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 历史发现 | 严重度 | 发现 |\n| --- | --- | --- | --- |\n| BUG-1 | R1-8 | P1 | R1-10: `import.ts` 重试重复。 |\n\n</details>',
        2,
      ],
      // #7252840164 #2: a shared business account in an ID column is not a
      // pairing token, so two disjoint P1 findings stay distinct with or without
      // the column, while a true translation of the same finding still merges.
      [
        '| Severity | ID | Finding |\n| --- | --- | --- |\n| P1 | acct-42 | `export.ts` 导出丢备注。 |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | ID | 发现 |\n| --- | --- | --- |\n| P1 | acct-42 | `import.ts` 重试生成重复订单。 |\n\n</details>',
        2,
      ],
      [
        '| Severity | ID | Finding |\n| --- | --- | --- |\n| P1 | acct-42 | `export.ts` `exportNotes` 导出丢备注。 |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | ID | 发现 |\n| --- | --- | --- |\n| P1 | acct-42 | `export.ts` `exportNotes` drops notes. |\n\n</details>',
        1,
      ],
      [
        '| Severity | Finding |\n| --- | --- |\n| P1 | `export.ts` 导出丢备注。 |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 发现 |\n| --- | --- |\n| P1 | `import.ts` 重试生成重复订单。 |\n\n</details>',
        2,
      ],
      [
        '| Finding ID | Severity | Finding |\n| --- | --- | --- |\n| R1-1 | P1 | `codec.ts` export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| R1-1 | P1 | `codec.ts` 导出丢备注。 |\n\n</details>',
        1,
      ],
      // An ID column never shadows the description's own id: the same id in the
      // column with different ids leading the descriptions is still a conflict,
      // for a generic `ID`/`编号` header and an explicit `Finding ID` alike.
      [
        '| ID | Severity | Finding |\n| --- | --- | --- |\n| R1-1 | P1 | R1-2: `codec.ts` export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| R1-1 | P1 | R1-3: `codec.ts` 重试导入重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Finding ID | Severity | Finding |\n| --- | --- | --- |\n| R1-1 | P1 | R1-2: `codec.ts` export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 发现编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| R1-1 | P1 | R1-3: `codec.ts` 重试导入重复创建订单。 |\n\n</details>',
        2,
      ],
      // The current id is compared across differently named columns even when the
      // rows share every other token (`Finding ID` vs the generic `编号`).
      [
        '| Finding ID | Severity | Finding |\n| --- | --- | --- |\n| BUG-1 | P1 | `codec.ts` export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| BUG-2 | P1 | `codec.ts` 导出丢备注。 |\n\n</details>',
        2,
      ],
      // A business value that the whole-row technical-word patterns would match
      // (`acct_42`) is excluded from pairing just like `acct-42`.
      [
        '| Severity | ID | Finding |\n| --- | --- | --- |\n| P1 | acct_42 | `export.ts` 导出丢备注。 |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | ID | 发现 |\n| --- | --- | --- |\n| P1 | acct_42 | `import.ts` 重试生成重复订单。 |\n\n</details>',
        2,
      ],
      // #7252501065 F3: every sentence delimiter after a leading id terminates it,
      // with or without a following space, so `R1-2，…` / `R1-2、…` / `R1-2, …` /
      // `R1-2; …` / `R1-2:…` still conflict with the EN `R1-1`, while the same id
      // with any delimiter is still a translation.
      ...['：', '，', '、', ', ', '; ', ':', '；'].map((sep) => [
        `**[P1]** R1-1: \`codec.ts\` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-2${sep}\`codec.ts\` 重试导入会重复创建订单。\n\n</details>`,
        2,
      ]),
      [
        '**[P1]** R1-1: `codec.ts` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-1，`codec.ts` 导出时丢备注。\n\n</details>',
        1,
      ],
      [
        '**[P1]** R1-1, `codec.ts` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-2, `codec.ts` 重试导入会重复创建订单。\n\n</details>',
        2,
      ],
      // A longer hyphen run still reads as no identity (`R1-1-extra` is not
      // `R1-1`), so it cannot conflict with the EN id; the rows then pair by
      // their shared file token like any unnumbered same-file pair.
      [
        '**[P1]** R1-2: `codec.ts` `exportNotes` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-1-extra: `codec.ts` `exportNotes` 导出时丢备注。\n\n</details>',
        1,
      ],
      // A decimal after the id (`R1-1.5`) is not a terminator either: no
      // identity, so it cannot conflict with the EN id.
      [
        '**[P1]** R1-2: `codec.ts` `exportNotes` drops export notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-1.5: `codec.ts` `exportNotes` 导出时丢备注。\n\n</details>',
        1,
      ],
      // #7252501065 F4: a historical `# | Finding | Severity | Status` table under a
      // synonymous previous-finding heading is exempt again (ATX and CJK), while a
      // current-round heading (`## Review items`) or prose mentioning earlier items
      // stays gated.
      [
        '## Earlier review items\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | Old bug | P1 | **fixed** |',
        0,
      ],
      [
        '## Previously addressed findings\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | Old bug | P1 | **fixed** |\n| F2 | Still open | P1 | **open** |',
        1,
      ],
      [
        '## Earlier findings (3511b654 → 420f5075)\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | Old bug | P1 | **fixed** |',
        0,
      ],
      [
        '## 历史问题\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | 旧问题 | P1 | **fixed** |',
        0,
      ],
      [
        '## Review items\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | Bug | P1 | fixed |',
        1,
      ],
      [
        '### Fixes for earlier review items found in the audit\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| F1 | Bug | P1 | fixed |',
        1,
      ],
      // #7253428634 #1: when `Previous finding` is the ONLY id column it states
      // the item that row dispositions, so the two lists are compared by that
      // id (3 distinct items here, 2 when both sides list the same items).
      // Alongside a separate finding-ID column it stays a mere reference.
      [
        '| Previous finding | Severity | Status |\n| --- | --- | --- |\n| R1-1 | P1 | reopened |\n| R1-2 | P1 | reopened |\n\n<details>\n<summary>中文说明</summary>\n\n| 历史发现 | 严重度 | 状态 |\n| --- | --- | --- |\n| R1-2 | P1 | reopened |\n| R1-3 | P1 | reopened |\n\n</details>',
        3,
      ],
      [
        '| Previous finding | Severity | Status |\n| --- | --- | --- |\n| R1-1 | P1 | reopened |\n| R1-2 | P1 | reopened |\n\n<details>\n<summary>中文说明</summary>\n\n| 历史发现 | 严重度 | 状态 |\n| --- | --- | --- |\n| R1-1 | P1 | reopened |\n| R1-2 | P1 | reopened |\n\n</details>',
        2,
      ],
      // #7253428634 #2: a sentence-initial fix-note listing several earlier ids
      // (`R1-8, R1-9 were fixed` / `R1-8、R1-9 已修复`) is not the new finding's
      // identity, while a single leading id plus a comma still is.
      [
        '**[P1]** R1-8, R1-9 were fixed. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8、R1-9 已修复。`import.ts` 重试重复创建订单。\n\n</details>',
        2,
      ],
      [
        '**[P1]** `export.ts` drops notes (R1-8, R1-9 were fixed).\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** `import.ts` 重试重复创建订单（R1-8、R1-9 已修复）。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-8 and R1-9 were fixed. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8 和 R1-9 已修复。`import.ts` 重试重复创建订单。\n\n</details>',
        2,
      ],
      // A single id as the SUBJECT of a fix predicate is a note too, while a
      // delimiter after the id keeps the identity and `fixed-rate` is not the
      // predicate `fixed`.
      [
        '**[P1]** R1-8 was fixed. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8 已修复。`import.ts` 重试重复创建订单。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-1: `codec.ts` drops notes. Also check `retry.ts`.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-2: `codec.ts` 重试重复创建订单。另见 `retry.ts`。\n\n</details>',
        2,
      ],
      [
        '| Severity | Finding |\n| --- | --- |\n| P1 | R1-1 fixed-rate billing charges twice in `billing.ts`. |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 发现 |\n| --- | --- |\n| P1 | R1-2 固定费率计费在 `billing.ts` 中重复扣款。 |\n\n</details>',
        2,
      ],
      // #7253428634 #3: a business `… ID` header (`Account ID`) is excluded from
      // pairing exactly like the bare `ID`, so renaming the column cannot change
      // the number of distinct defects; a true translation still merges.
      [
        '| Severity | Account ID | Finding |\n| --- | --- | --- |\n| P1 | acct-42 | `export.ts` 导出丢备注。 |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | Account ID | 发现 |\n| --- | --- | --- |\n| P1 | acct-42 | `import.ts` 重试生成重复订单。 |\n\n</details>',
        2,
      ],
      [
        '| Severity | Account ID | Finding |\n| --- | --- | --- |\n| P1 | acct-42 | `export.ts` `exportNotes` drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | Account ID | 发现 |\n| --- | --- | --- |\n| P1 | acct-42 | `export.ts` `exportNotes` 导出丢备注。 |\n\n</details>',
        1,
      ],
      [
        '| Severity | 账户编号 | Finding |\n| --- | --- | --- |\n| P1 | acct-42 | `export.ts` 导出丢备注。 |\n\n<details>\n<summary>中文说明</summary>\n\n| 严重度 | 账户编号 | 发现 |\n| --- | --- | --- |\n| P1 | acct-42 | `import.ts` 重试生成重复订单。 |\n\n</details>',
        2,
      ],
      // #7253428634 #4 (P2): a custom id in an explicit finding-ID column pairs a
      // translation of the same item, so a fold translating only some listed
      // items is not counted twice; `Bug ID`/`缺陷编号` are finding-id headers too.
      [
        '| Finding ID | Severity | Finding |\n| --- | --- | --- |\n| BUG-101 | P1 | Export omits the invoice notes. |\n| BUG-102 | P1 | Retry import creates a duplicate order. |\n\n<details>\n<summary>中文说明</summary>\n\n| 发现编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| BUG-102 | P1 | 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Finding ID | Severity | Finding |\n| --- | --- | --- |\n| BUG-101 | P1 | Export omits the invoice notes. |\n| BUG-102 | P1 | Retry import creates a duplicate order. |\n\n<details>\n<summary>中文说明</summary>\n\n| 发现编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| BUG-101 | P1 | 导出时漏掉发票备注。 |\n| BUG-102 | P1 | 重试导入会重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '| Bug ID | Severity | Finding |\n| --- | --- | --- |\n| BUG-1 | P1 | `codec.ts` export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 缺陷编号 | 严重度 | 发现 |\n| --- | --- | --- |\n| BUG-2 | P1 | `codec.ts` 导出丢备注。 |\n\n</details>',
        2,
      ],
      // Canonical ids conflict ACROSS sources too: a prose-led `R1-1` and a
      // table's explicit `R1-2` share no claim kind, so the canonical leading id
      // is what keeps them apart.
      [
        '**[P1]** R1-1: `codec.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n| Finding ID | Severity | Finding |\n| --- | --- | --- |\n| R1-2 | P1 | `codec.ts` 重试重复创建订单。 |\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-1: `codec.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n| Finding ID | Severity | Finding |\n| --- | --- | --- |\n| R1-1 | P1 | `codec.ts` 导出丢备注。 |\n\n</details>',
        1,
      ],
      // #7253958675 #1: a finding-id header keeps every separator spelling —
      // `finding_id`, `finding-id` and `Finding ID` are all finding-id columns,
      // never business ones.
      ...['finding_id', 'finding-id', 'Finding ID'].map((header) => [
        `| ${header} | Severity | Finding |\n| --- | --- | --- |\n| BUG-1 | P1 | \`codec.ts\` export drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| ${header} | 严重度 | 发现 |\n| --- | --- | --- |\n| BUG-2 | P1 | \`codec.ts\` 重试导入重复创建订单。 |\n\n</details>`,
        2,
      ]),
      // #7253958675 #2: a `Prior finding` column is the row identity ONLY in a
      // disposition table; in an ordinary findings table it is a shared
      // reference and must not pair two different defects.
      [
        '| Prior finding | Severity | Finding |\n| --- | --- | --- |\n| R1-8 | P1 | `export.ts` drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n| 历史发现 | 严重度 | 发现 |\n| --- | --- | --- |\n| R1-8 | P1 | `import.ts` 重试创建重复订单。 |\n\n</details>',
        2,
      ],
      [
        '| Previous finding | Severity | Status |\n| --- | --- | --- |\n| R1-1 | P1 | reopened |\n| R1-2 | P1 | reopened |\n\n<details>\n<summary>中文说明</summary>\n\n| 历史发现 | 严重度 | 状态 |\n| --- | --- | --- |\n| R1-2 | P1 | reopened |\n| R1-3 | P1 | reopened |\n\n</details>',
        3,
      ],
      // #7253958675 #3: a delimiter after the id separates it from the
      // description, so a description opening with `Closed`/`Verified` keeps the
      // id, while a bare id followed by the predicate is still a note (also when
      // wrapped in emphasis).
      [
        '**[P1]** R1-1: Closed sessions in `session.ts` lose notes on export.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-2: `session.ts` 重试时重复创建会话。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-1: Verified accounts in `auth.ts` lose the audit trail.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-2: `auth.ts` 重试时丢失审计记录。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-1: Closed sessions in `session.ts` lose notes on export.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-1: `session.ts` 中已关闭会话导出时丢备注。\n\n</details>',
        1,
      ],
      [
        '**[P1]** **R1-8** was fixed. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** **R1-8** 已修复。`import.ts` 重试重复创建订单。\n\n</details>',
        2,
      ],
      // #7254132874 #1: a historical-status PHRASE ends its clause, whatever
      // delimiter precedes it — parentheses, colon or nothing — while a
      // description that merely opens with the same word keeps its id.
      [
        '**[P1]** R1-8 (fixed last round) `export.ts` drops notes on export.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8（已修复）`import.ts` 重试产生重复订单。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-8: fixed last round. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8: 已修复。`import.ts` 重试产生重复订单。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-8: resolved in 9a77864b. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8: 已解决。`import.ts` 重试产生重复订单。\n\n</details>',
        2,
      ],
      // Both sides carrying the qualifier isolates the qualifier clause: without
      // it both rows would keep `R1-8` and merge on that shared id.
      [
        '**[P1]** R1-8 (fixed last round) `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8 (fixed last round) `import.ts` 重试重复创建订单。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-8: resolved in 9a77864b. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8: resolved in 9a77864b. `import.ts` 重试重复创建订单。\n\n</details>',
        2,
      ],
      // A CJK status phrase ends at `。`, which is not a word character: the
      // `(?![\w-])` guard admits it where a `\b` boundary would not.
      [
        '**[P1]** R1-8 已修复。`export.ts` 导出丢备注。\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8 已修复。`import.ts` 重试重复创建订单。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-8 (fixed last round) `export.ts` `exportNotes` drops notes on export.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8（已修复）`export.ts` 的 `exportNotes` 导出时丢备注。\n\n</details>',
        1,
      ],
      [
        '**[P1]** R1-1: 已修复的重试逻辑在 `retry.ts` 仍重复创建订单。\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-2: `retry.ts` 导出时丢备注。\n\n</details>',
        2,
      ],
      // #7254132874 #2: a historical-findings section keeps the row id even with
      // no status column (`Previous findings (still open)`), while an ordinary
      // table's prior column stays a reference and a separate finding-ID column
      // still wins inside such a section.
      [
        '## Previous findings (still open)\n\n| Previous finding | Severity | Finding |\n| --- | --- | --- |\n| R1-1 | P1 | `codec.ts` drops notes. |\n| R1-2 | P1 | `codec.ts` retry duplicates orders. |\n\n<details>\n<summary>中文说明</summary>\n\n## 历史发现（仍未解决）\n\n| 历史发现 | 严重度 | 发现 |\n| --- | --- | --- |\n| R1-2 | P1 | `codec.ts` 重试重复创建订单。 |\n| R1-3 | P1 | `codec.ts` 把空金额存为零。 |\n\n</details>',
        3,
      ],
      [
        '## Previous findings (still open)\n\n| Finding ID | Prior finding | Severity | Finding |\n| --- | --- | --- | --- |\n| BUG-1 | R1-8 | P1 | `export.ts` drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n## 历史发现（仍未解决）\n\n| 发现编号 | 历史发现 | 严重度 | 发现 |\n| --- | --- | --- | --- |\n| BUG-2 | R1-8 | P1 | `import.ts` 重试重复创建订单。 |\n\n</details>',
        2,
      ],
      // Cross-rule interactions: a business column beside the historical id, a
      // generic `#` column outranking the prior column inside a history section,
      // a description opening with `Resolved` + noun, and the section state
      // resetting at a later heading.
      [
        '## Previous findings (still open)\n\n| Previous finding | Account ID | Severity | Finding |\n| --- | --- | --- | --- |\n| R1-1 | acct-42 | P1 | `codec.ts` drops notes. |\n| R1-2 | acct-42 | P1 | `codec.ts` retry duplicates. |\n\n<details>\n<summary>中文说明</summary>\n\n## 历史发现（仍未解决）\n\n| 历史发现 | Account ID | 严重度 | 发现 |\n| --- | --- | --- | --- |\n| R1-2 | acct-42 | P1 | `codec.ts` 重试重复。 |\n| R1-3 | acct-42 | P1 | `codec.ts` 空金额存零。 |\n\n</details>',
        3,
      ],
      [
        '## Previous findings (still open)\n\n| # | Prior finding | Severity | Finding |\n| --- | --- | --- | --- |\n| 1 | R1-8 | P1 | `codec.ts` `exportNotes` drops notes. |\n| 2 | R1-8 | P1 | `codec.ts` `importOrders` retry duplicates. |\n\n<details>\n<summary>中文说明</summary>\n\n## 历史发现（仍未解决）\n\n| 编号 | 历史发现 | 严重度 | 发现 |\n| --- | --- | --- | --- |\n| 1 | R1-8 | P1 | `codec.ts` `exportNotes` 导出丢备注。 |\n| 2 | R1-8 | P1 | `codec.ts` `importOrders` 重试重复。 |\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-1: Resolved orders in `orders.ts` lose the refund line.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-2: `orders.ts` 重试时丢失退款行。\n\n</details>',
        2,
      ],
      [
        '## Previous findings (still open)\n\n| Previous finding | Severity | Finding |\n| --- | --- | --- |\n| R1-8 | P1 | `export.ts` drops notes. |\n\n### New findings\n\n| Prior finding | Severity | Finding |\n| --- | --- | --- |\n| R1-8 | P1 | `import.ts` 重试重复创建订单。 |',
        2,
      ],
      // #7254772792 #1: a status NOTE is a clause made only of status and
      // function words — a longer EN qualifier or a CJK qualifier before the
      // predicate still reads as a note, while an enumeration comma inside a
      // description does not end the clause. Symmetric sides pin each branch.
      [
        '**[P1]** R1-8 was fixed in the previous round. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8 已在上一轮修复。`import.ts` 重试产生重复订单。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-8 已在上一轮修复。`export.ts` 导出丢备注。\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8 已在上一轮修复。`import.ts` 重试产生重复订单。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-8 was fixed in the previous round. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-8 was fixed in the previous round. `import.ts` retry duplicates.\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-1: Closed, cancelled, and expired orders in `orders.ts` double-charge.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-2: `orders.ts` 导出时丢地址。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-1: Closed, cancelled, and expired orders in `orders.ts` double-charge.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-2: Closed, cancelled, and expired orders in `orders.ts` 导出丢地址。\n\n</details>',
        2,
      ],
      [
        '**[P1]** R1-1: Closed, cancelled, and expired orders in `orders.ts` double-charge.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-1: `orders.ts` 中已关闭、已取消与已过期订单重复扣款。\n\n</details>',
        1,
      ],
      // Positive-evidence default: the same id on both sides does NOT merge
      // rows whose technical subjects are disjoint — different files are
      // different defects, whatever the id or the fix-note says.
      [
        '**[P1]** R1-1: in the previous round. `export.ts` drops notes.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R1-1: in the previous round. `import.ts` retry duplicates.\n\n</details>',
        2,
      ],
      // #7254772792 #2: a translation fold inherits the historical section it
      // sits in, and its own heading still overrides that inheritance.
      [
        '## Previous findings (still open)\n\n| Previous finding | Severity | Finding |\n| --- | --- | --- |\n| R1-1 | P1 | `codec.ts` drops notes. |\n| R1-2 | P1 | `codec.ts` retry duplicates orders. |\n\n<details>\n<summary>中文说明</summary>\n\n| 历史发现 | 严重度 | 发现 |\n| --- | --- | --- |\n| R1-2 | P1 | `codec.ts` 重试重复创建订单。 |\n| R1-3 | P1 | `codec.ts` 把空金额存为零。 |\n\n</details>',
        3,
      ],
      [
        '## Previous findings (still open)\n\n| Previous finding | Severity | Finding |\n| --- | --- | --- |\n| R1-8 | P1 | `export.ts` drops notes. |\n\n<details>\n<summary>中文说明</summary>\n\n### New findings\n\n| 历史发现 | 严重度 | 发现 |\n| --- | --- | --- |\n| R1-8 | P1 | `import.ts` 重试创建重复订单。 |\n\n</details>',
        2,
      ],
      [
        '## Previous findings (still open)\n\n| Previous finding | Severity | Finding |\n| --- | --- | --- |\n| R1-1 | P1 | `codec.ts` drops notes. |\n| R1-2 | P1 | `codec.ts` retry duplicates. |\n\n<details>\n<summary>中文说明</summary>\n\n| 历史发现 | 严重度 | 发现 |\n| --- | --- | --- |\n| R1-1 | P1 | `codec.ts` 导出丢备注。 |\n| R1-2 | P1 | `codec.ts` 重试重复。 |\n\n</details>',
        2,
      ],
    ];
    for (const [body, expectedCount, opts] of r1Entrances) {
      expect(extractBlockingFindings(body, opts)).toHaveLength(expectedCount);
    }
  });

  it('closes R1-2..R1-7 and R1-9..R1-12: all thread comments, truncation, reviewBodies, merge-ready-only report exemption, bilingual anti-absorption, citation edge cases, closed-thread not-measured, non-author no-defect-claimed, and fail-closed shape pins', () => {
    const u1 =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-123456';
    const u2 =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7241663536';

    // R1-2: [P1] in thread.comments[1] yields 1 item; truncation refuses merge-ready;
    // missing issueComments or missing association fails closed.
    const replyP1Snap = {
      threads: [
        {
          resolved: false,
          commentCount: 2,
          comments: [
            {
              author: 'reviewer1',
              association: 'MEMBER',
              url: 'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r111',
              review: null,
              body: 'Nit: rename variable.',
            },
            {
              author: 'maintainer1',
              association: 'OWNER',
              url: 'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r112',
              review: null,
              body: '[P1] Second comment in thread uncovers real data loss.',
            },
          ],
        },
      ],
      changeRequests: [],
      issueComments: [],
    };
    const replyP1Res = extractBlockingReviewItems(replyP1Snap, {
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18609 },
    });
    expect(replyP1Res.errors).toEqual([]);
    expect(replyP1Res.items.map((i) => i.url)).toEqual([
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r112',
    ]);

    const truncatedCheck = checkArtifacts({
      files: makePassingFiles({
        report: `PR #18609 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.`,
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18609 },
      reviewThreadsText: JSON.stringify({
        threads: [],
        changeRequests: [],
        issueComments: [],
        issueCommentCount: 130,
      }),
    });
    expect(truncatedCheck.errors).toEqual(
      expect.arrayContaining([expect.stringMatching(/snapshot is truncated/)]),
    );

    expect(
      extractBlockingReviewItems({ threads: [], changeRequests: [] }).errors,
    ).toContain('--review-threads snapshot issueComments must be an array');
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        issueComments: [{ author: 'm', url: u2, body: '[P1] missing assoc' }],
      }).errors,
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/missing required association string/),
      ]),
    );

    // R1-3: expectedReviewSha256 digest with omitted reviewThreadsText refuses merge-ready even without --require-guard.
    const omittedSnapshot = checkArtifacts({
      files: makePassingFiles(),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      expectedReviewSha256: 'b'.repeat(64),
      fidelityTriggerPaths: [],
    });
    expect(omittedSnapshot.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/merge-ready requires --review-threads/),
      ]),
    );

    // R1-4: Type-2 HTML comment closed on fence-looking line hides URL; pasted checker error
    // cannot satisfy citation; 8-digit date 20251129 is NOT a foreign anchor; section-headed
    // `### Finding 2 of 2` passes; `a|b` in wrapped prose passes; 6-digit id isolates cleanly;
    // escaped backtick \`[P1]\` renders as visible blocker.
    expect(
      reportMentionsReviewFinding(
        `<!--\n${u2} findings 1 and 2\n\`\`\` -->\nClean summary.`,
        u2,
        1,
        2,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `  error report.md does not reference verified blocking issue-comment ${u2} (finding 2 of 2)`,
        u2,
        2,
        2,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified ${u2} on 20251129 (findings 1 and 2).`,
        u2,
        2,
        2,
        { knownUrls: [u2] },
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `### Finding 2 of 2\n\nCitation: ${u2}`,
        u2,
        2,
        2,
        { knownUrls: [u2] },
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Verified ${u2} handling a|b\nfor findings 1 and 2.`,
        u2,
        2,
        2,
        { knownUrls: [u2] },
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `${u2} findings 1 and 2. ${u1} finding 1.`,
        u1,
        2,
        2,
        { knownUrls: [u1, u2] },
      ),
    ).toBe(false);
    expect(
      extractBlockingFindings(
        'Literal \\`[P1]\\` escaped backticks still block.',
      ),
    ).toHaveLength(1);

    // R1-5: Shared URL / bare number 18609 must NOT absorb disjoint fold blocker;
    // reversed 2x2 fold stays 2 (no phantom); 2 EN + 1 unrelated prose fold item stays 3.
    expect(
      extractBlockingFindings(
        `1. **[P1] \`verify-pr-prepare.mjs\` leaks nonce (see ${u2}).**\n\n<details>\n<summary>中文说明</summary>\n\n1. **[P1] \`verify-pr-guard.mjs\` drops push (see ${u2}).**\n\n</details>`,
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '1. **[P1] Issue 18609 breaks parser.**\n\n<details>\n<summary>中文说明</summary>\n\n1. **[P1] 问题 18609 导致数据丢失。**\n\n</details>',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '1. **[P1] Issue 18609 breaks `alpha.ts`.**\n\n<details>\n<summary>中文说明</summary>\n\n1. **[P1] 问题 18609 导致 `beta.ts` 数据丢失。**\n\n</details>',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '1. **[P1] `alpha.ts` drops `FIFO`.**\n2. **[P1] `beta.ts` `splitHardlinks` splits links.**\n\n<details>\n<summary>中文说明</summary>\n\n- **[P1] `beta.ts` `splitHardlinks` 拆散硬链接。**\n- **[P1] `alpha.ts` 丢弃 `FIFO`。**\n\n</details>',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '1. **[P1] Export drops notes.**\n2. **[P1] Import duplicates rows.**\n\n<details>\n<summary>中文说明</summary>\n\n- **[P1] 仅写在中文里的第三条独立问题。**\n\n</details>',
      ),
    ).toHaveLength(3);

    // R1-6: `/verify-pr` report with Verdict: blocked carrying [P1] MUST NOT be exempted.
    const blockedReportSnap = {
      threads: [],
      changeRequests: [],
      issueComments: [
        {
          author: 'wenshao',
          association: 'OWNER',
          url: u2,
          body: 'PR #18609 — **Verdict: blocked**\n\n1. **[P1] Real blocker found by verifier.**\n\n_— claude-opus-4-7 via Qwen Code /verify-pr (v0.29.0; skill b101e34406e5)_',
        },
      ],
    };
    expect(
      extractBlockingReviewItems(blockedReportSnap, {
        coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18609 },
      }).items,
    ).toHaveLength(1);

    // R1-7: COMMENTED review body carrying [P1] yields 1 review-body item and refuses uncovered merge-ready.
    const commentedReviewSnap = {
      threads: [],
      changeRequests: [],
      reviewBodies: [
        {
          author: 'colleague',
          association: 'MEMBER',
          state: 'COMMENTED',
          url: 'https://github.com/QwenLM/qwen-code/pull/18609#pullrequestreview-555555',
          body: '[P1] data loss on resume',
        },
      ],
      issueComments: [],
    };
    const r7Check = checkArtifacts({
      files: makePassingFiles({
        report: `PR #18609 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.`,
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18609 },
      reviewThreadsText: JSON.stringify(commentedReviewSnap),
    });
    expect(r7Check.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /merge-ready omits open blocking review-body .*pullrequestreview-555555/,
        ),
      ]),
    );

    // R1-9: Closed non-blocking thread recorded `not-measured` passes merge-ready when all open blockers are `not-reproduced`.
    const r9Check = checkArtifacts({
      files: makePassingFiles({
        report: `PR #18609 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n\nVerified ${u2}.`,
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          transform: 'none',
          reviewCoverage: [
            { url: u2, status: 'not-reproduced', evidence: 'verified' },
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r200002',
              status: 'not-measured',
              reason: 'closed non-blocking nit thread',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18609 },
      reviewThreadsText: JSON.stringify({
        threads: [
          {
            resolved: true,
            comments: [
              {
                author: 'reviewer1',
                association: 'MEMBER',
                url: 'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r200002',
                review: null,
                body: 'Nit: typo in comment.',
              },
            ],
          },
        ],
        changeRequests: [],
        issueComments: [
          {
            author: 'reviewer1',
            association: 'MEMBER',
            url: u2,
            body: '[P1] open blocker',
          },
        ],
      }),
    });
    expect(r9Check.errors).toEqual([]);

    // R1-12: an OPEN blocking item is refused as `no-defect-claimed` regardless
    // of who authored the comment — there is no authorship exemption.
    const r12Refused = checkArtifacts({
      files: makePassingFiles({
        report: `PR #18609 (${HEAD_OID}) — **Verdict: merge-ready**\n\n## Methodology\n\n**Boundary.** Container.`,
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          reviewCoverage: [
            {
              url: u2,
              status: 'no-defect-claimed',
              reason: 'addressed by design',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
      coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18609 },
      reviewThreadsText: JSON.stringify({
        threads: [],
        changeRequests: [],
        issueComments: [
          {
            author: 'other-maintainer',
            association: 'MEMBER',
            url: u2,
            body: '[P1] real bug',
          },
        ],
      }),
    });
    expect(r12Refused.errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /cannot dismiss open blocking issue-comment .* as no-defect-claimed/,
        ),
      ]),
    );

    // R1-10: Pin remaining fail-closed branches (non-PR URL, non-object/non-array/missing-url shapes,
    // `reproduced` under merge-ready, and --review-threads passed under reviewSha256=null or without --context).
    expect(
      extractBlockingReviewItems(
        {
          threads: [],
          changeRequests: [],
          issueComments: [
            {
              author: 'm',
              association: 'OWNER',
              url: 'https://example.com/not-a-pr',
              body: '[P1] bad url',
            },
          ],
        },
        { coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18609 } },
      ).errors,
    ).toEqual(expect.arrayContaining([expect.stringMatching(/non-PR URL/)]));
    expect(extractBlockingReviewItems(null).errors).toContain(
      '--review-threads snapshot must be a JSON object',
    );
    expect(
      extractBlockingReviewItems({
        threads: 'bad',
        changeRequests: 'bad',
        issueComments: 'bad',
      }).errors,
    ).toHaveLength(3);
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        issueComments: [
          { author: 'm', association: 'OWNER', url: '', body: '[P1] no url' },
        ],
      }).errors,
    ).toContain(
      '--review-threads contains a blocking issue comment with no url',
    );
    const reproducedCheck = checkArtifacts({
      files: makePassingFiles({
        assertions: JSON.stringify({
          pass: 10,
          fail: 0,
          total: 10,
          reviewCoverage: [
            { url: u2, status: 'reproduced', evidence: 'still fails' },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      expectedHead: HEAD_OID,
    });
    expect(reproducedCheck.errors).toEqual(
      expect.arrayContaining([expect.stringMatching(/marked reproduced/)]),
    );
  });
});

// Shape cross-product, not repro-plus-mirror: expectations are derived from
// intent (different technical subjects or different stated ids => distinct;
// same subject and compatible ids => one translation), so a regression anywhere
// in the dimension space fails here instead of waiting for a sampled repro.
describe('bilingual pairing shape cross-product', () => {
  const fold = (en, zh) =>
    `${en}\n\n<details>\n<summary>中文说明</summary>\n\n${zh}\n\n</details>`;
  const LEADINS = [
    ['', ''],
    ['R1-8 was fixed. ', 'R1-8 已修复。'],
    ['R1-8 was fixed, but ', 'R1-8 已修复，但'],
    ['R1-8 was fixed; ', 'R1-8 已修复；'],
    ['R1-8 (fixed last round) ', 'R1-8（已修复）'],
    ['R1-8: fixed last round. ', 'R1-8: 已修复。'],
    ['R1-8 was fixed in 9a77864b. ', 'R1-8 已在 9a77864b 修复。'],
    ['R1-8 was fixed in `9a77864b`. ', 'R1-8 已在 `9a77864b` 修复。'],
    ['R1-8 was fixed in the previous round. ', 'R1-8 已在上一轮修复。'],
    ['R1-8, R1-9 were fixed. ', 'R1-8、R1-9 已修复。'],
    ['Closed, cancelled, and expired orders ', '已关闭、已取消与已过期订单'],
    ['Closed sessions ', '已关闭的会话'],
  ];
  const IDS = [
    ['R1-1: ', 'R1-1: ', false],
    ['R1-1: ', 'R1-2: ', true],
    ['', '', false],
  ];
  const SUBJECTS = [
    [
      'in `export.ts` `exportNotes` lose notes',
      '在 `export.ts` 的 `exportNotes` 导出丢备注',
      false,
    ],
    [
      'in `export.ts` `exportNotes` lose notes',
      '在 `import.ts` `importOrders` 重试重复创建订单',
      true,
    ],
    ['lose the invoice notes', '丢失发票备注', false],
  ];
  it('never merges distinct subjects or distinct stated ids across the prose shape space', () => {
    let cases = 0;
    for (const [leadEn, leadZh] of LEADINS) {
      for (const [idEn, idZh, idConflict] of IDS) {
        for (const [subEn, subZh, subConflict] of SUBJECTS) {
          const hasPositiveIdentity =
            (idEn !== '' && idEn === idZh) || subEn.includes('`');
          const want =
            idConflict || subConflict || !hasPositiveIdentity ? 2 : 1;
          const body = fold(
            `**[P1]** ${leadEn}${idEn}${subEn}.`,
            `**[P1]** ${leadZh}${idZh}${subZh}。`,
          );
          expect(
            extractBlockingFindings(body).length,
            JSON.stringify({ leadEn, idEn, idZh, subZh, want }),
          ).toBe(want);
          cases += 1;
        }
      }
    }
    expect(cases).toBe(108);
  });

  it('keeps id-column roles and section context consistent across the table shape space', () => {
    const HEADERS = [
      [
        'finding-id',
        '| Finding ID | Severity | Finding |',
        '| 发现编号 | 严重度 | 发现 |',
        true,
      ],
      [
        'underscore',
        '| finding_id | Severity | Finding |',
        '| finding_id | 严重度 | 发现 |',
        true,
      ],
      [
        'prior-only',
        '| Previous finding | Severity | Finding |',
        '| 历史发现 | 严重度 | 发现 |',
        'history',
      ],
      [
        'business',
        '| Severity | Account ID | Finding |',
        '| 严重度 | Account ID | 发现 |',
        false,
      ],
    ];
    const SEP = '| --- | --- | --- |';
    const SUBJECTS = [
      [
        '`export.ts` `exportNotes` drops notes',
        '`export.ts` `exportNotes` 导出丢备注',
        false,
      ],
      [
        '`export.ts` `exportNotes` drops notes',
        '`import.ts` `importOrders` 重试重复创建订单',
        true,
      ],
    ];
    const IDS = [
      ['BUG-1', 'BUG-1', false],
      ['BUG-1', 'BUG-2', true],
    ];
    const SECTIONS = [
      ['', false],
      ['## Previous findings (still open)\n\n', true],
    ];
    let cases = 0;
    for (const [, hEn, hZh, idRole] of HEADERS) {
      for (const [idEn, idZh, idConflict] of IDS) {
        for (const [subEn, subZh, subConflict] of SUBJECTS) {
          for (const [pre, inHistory] of SECTIONS) {
            const identifies =
              idRole === true || (idRole === 'history' && inHistory);
            const want = subConflict || (identifies && idConflict) ? 2 : 1;
            const rowEn = hEn.includes('Account ID')
              ? `| P1 | ${idEn} | ${subEn} |`
              : `| ${idEn} | P1 | ${subEn} |`;
            const rowZh = hZh.includes('Account ID')
              ? `| P1 | ${idZh} | ${subZh} |`
              : `| ${idZh} | P1 | ${subZh} |`;
            const body = fold(
              `${pre}${hEn}\n${SEP}\n${rowEn}`,
              `${hZh}\n${SEP}\n${rowZh}`,
            );
            expect(
              extractBlockingFindings(body).length,
              JSON.stringify({ hEn, idEn, idZh, subZh, pre, want }),
            ).toBe(want);
            cases += 1;
          }
        }
      }
    }
    expect(cases).toBe(32);
  });

  it('initialises each translation fold from its own enclosing section', () => {
    // #7255165584 #3: a heading inside the FIRST fold must not decide the
    // section state of the SECOND fold.
    const body =
      '### 当前发现\n\n<details>\n<summary>中文说明</summary>\n\n| 发现 | 严重度 |\n| --- | --- |\n| 无关项 | P1 |\n\n</details>\n\n' +
      '## Previous findings (still open)\n\n| Previous finding | Severity | Finding |\n| --- | --- | --- |\n' +
      '| R1-1 | P1 | `codec.ts` drops notes. |\n| R1-2 | P1 | `codec.ts` retry duplicates. |\n\n' +
      '<details>\n<summary>中文说明</summary>\n\n| 历史发现 | 严重度 | 发现 |\n| --- | --- | --- |\n' +
      '| R1-2 | P1 | `codec.ts` 重试重复创建订单。 |\n| R1-3 | P1 | `codec.ts` 把空金额存为零。 |\n\n</details>';
    const found = extractBlockingFindings(body);
    expect(found).toHaveLength(4);
    expect(found.some((f) => f.excerpt.includes('R1-3'))).toBe(true);
  });
});

// Full family sweep: lead-ins about earlier items, "see also" references and
// path spellings must never change the count; only the CURRENT defect's id and
// subjects decide it. Expectations come from intent, so any regression in the
// dimension space fails here rather than waiting for a sampled repro.
describe('lead-in / reference / subject family', () => {
  const fold = (en, zh) =>
    `${en}\n\n<details>\n<summary>中文说明</summary>\n\n${zh}\n\n</details>`;
  const LEAD = [
    ['', ''],
    ['R1-8 was fixed. ', 'R1-8 已修复。'],
    ['R1-8 was fixed, but ', 'R1-8 已修复，但'],
    ['R1-8 was fixed; ', 'R1-8 已修复；'],
    ['R1-8 (fixed last round) ', 'R1-8（已修复）'],
    ['R1-8: fixed last round. ', 'R1-8: 已修复。'],
    ['R1-8 was fixed in 9a77864b. ', 'R1-8 已在 9a77864b 修复。'],
    ['R1-8 was fixed in `9a77864b`. ', 'R1-8 已在 `9a77864b` 修复。'],
    ['R1-8 was fixed in the previous round. ', 'R1-8 已在上一轮修复。'],
    ['R1-8, R1-9 were fixed. ', 'R1-8、R1-9 已修复。'],
    ['R1-8 was fixed in `legacy.ts`. ', 'R1-8 已在 `legacy.ts` 修复。'],
  ];
  const CUR = [
    ['R2-1: ', 'R2-1: ', false],
    ['R2-1: ', 'R2-2: ', true],
    ['', '', false],
  ];
  const REF = [
    ['', ''],
    [' (see also R2-2)', '（另见 R2-2）'],
    [' (see also R2-2)', '（另见 R2-1）'],
    [' (see also R1-8)', ''],
  ];
  const SUB = [
    [
      'in `export.ts` `exportNotes` lose notes',
      '在 `export.ts` 的 `exportNotes` 导出丢备注',
      false,
    ],
    [
      'in `export.ts` `exportNotes` lose notes',
      '在 `import.ts` `importOrders` 重试重复创建订单',
      true,
    ],
    [
      'in `src/codec.ts` `parseCodec` lose notes',
      '在 `codec.ts` 的 `parseCodec` 导出丢备注',
      false,
    ],
    ['lose the invoice notes', '丢失发票备注', false],
  ];
  it('counts by the current defect across 528 prose shapes', () => {
    let cases = 0;
    for (const [le, lz] of LEAD)
      for (const [ce, cz, idConflict] of CUR)
        for (const [re, rz] of REF)
          for (const [se, sz, subConflict] of SUB) {
            const hasPositiveIdentity =
              (ce !== '' && ce === cz) || se.includes('`');
            const want =
              idConflict || subConflict || !hasPositiveIdentity ? 2 : 1;
            const body = fold(
              `**[P1]** ${le}${ce}${se}${re}.`,
              `**[P1]** ${lz}${cz}${sz}${rz}。`,
            );
            expect(
              extractBlockingFindings(body).length,
              JSON.stringify({ le, ce, cz, re, sz, want }),
            ).toBe(want);
            cases += 1;
          }
    expect(cases).toBe(528);
  });

  it('counts by the current defect across 648 table shapes', () => {
    const SEP = '| --- | --- | --- |';
    const HEADERS = [
      [
        '| Finding ID | Severity | Finding |',
        '| 发现编号 | 严重度 | 发现 |',
        'id',
      ],
      [
        '| Previous finding | Severity | Finding |',
        '| 历史发现 | 严重度 | 发现 |',
        'prior',
      ],
      ['| Severity | Finding | Detail |', '| 严重度 | 发现 | 细节 |', 'none'],
    ];
    const IDS = [
      ['R2-1', 'R2-1', false],
      ['R2-1', 'R2-2', true],
    ];
    const SECT = [
      ['', false],
      ['## Previous findings (still open)\n\n', true],
    ];
    const TLEAD = [LEAD[0], LEAD[1], LEAD[2], LEAD[4], LEAD[7], LEAD[10]];
    const TREF = [REF[0], REF[1], REF[2]];
    const TSUB = [
      [
        '`export.ts` `exportNotes` drops notes',
        '`export.ts` `exportNotes` 导出丢备注',
        false,
      ],
      [
        '`export.ts` `exportNotes` drops notes',
        '`import.ts` `importOrders` 重试重复创建订单',
        true,
      ],
      [
        '`src/codec.ts` `parseCodec` drops notes',
        '`codec.ts` `parseCodec` 导出丢备注',
        false,
      ],
    ];
    let cases = 0;
    for (const [hEn, hZh, role] of HEADERS)
      for (const [idEn, idZh, idConflict] of IDS)
        for (const [le, lz] of TLEAD)
          for (const [re, rz] of TREF)
            for (const [se, sz, subConflict] of TSUB)
              for (const [pre, inHistory] of SECT) {
                const identifies =
                  role === 'id' || (role === 'prior' && inHistory);
                const want = subConflict || (identifies && idConflict) ? 2 : 1;
                const rowEn =
                  role === 'none'
                    ? `| P1 | ${le}${se}${re} | x |`
                    : `| ${idEn} | P1 | ${le}${se}${re} |`;
                const rowZh =
                  role === 'none'
                    ? `| P1 | ${lz}${sz}${rz} | x |`
                    : `| ${idZh} | P1 | ${lz}${sz}${rz} |`;
                const body = fold(
                  `${pre}${hEn}\n${SEP}\n${rowEn}`,
                  `${hZh}\n${SEP}\n${rowZh}`,
                );
                expect(
                  extractBlockingFindings(body).length,
                  JSON.stringify({ hEn, idEn, idZh, le, re, sz, pre, want }),
                ).toBe(want);
                cases += 1;
              }
    expect(cases).toBe(648);
  });

  it('never absorbs an unpaired item when the two sides list different counts', () => {
    // N-vs-M: with no ids and no technical subjects left after the lead-in is
    // stripped, nothing may pair — the extra item must stay unverified.
    const leads = [
      ['', ''],
      ['R1-8 was fixed. ', 'R1-8 已修复。'],
      ['R1-8 was fixed in `legacy.ts`. ', 'R1-8 已在 `legacy.ts` 修复。'],
      ['R1-8: fixed last round. ', 'R1-8: 已修复。'],
      ['R1-8, R1-9 were fixed. ', 'R1-8、R1-9 已修复。'],
    ];
    for (const [le, lz] of leads) {
      const body =
        `**[P1]** ${le}导出发票丢备注。\n\n**[P1]** ${le}保存设置后丢失键盘焦点。\n\n` +
        `<details>\n<summary>中文说明</summary>\n\n**[P1]** ${lz}重复导入会生成两份订单。\n\n</details>`;
      expect(extractBlockingFindings(body).length, JSON.stringify({ le })).toBe(
        3,
      );
    }
  });

  it('keeps a heading inside one fold out of the next fold inherited state', () => {
    const hist = (h, rows) => `${h}\n| --- | --- | --- |\n${rows.join('\n')}`;
    const body =
      '<details>\n<summary>中文说明</summary>\n\n### 概览\n\n说明文字。\n\n</details>\n\n' +
      '## Previous findings (still open)\n\n' +
      hist('| Previous finding | Severity | Finding |', [
        '| R1-1 | P1 | `codec.ts` drops notes. |',
        '| R1-2 | P1 | `codec.ts` retry duplicates. |',
      ]) +
      '\n\n<details>\n<summary>中文说明</summary>\n\n' +
      hist('| 历史发现 | 严重度 | 发现 |', [
        '| R1-2 | P1 | `codec.ts` 重试重复创建订单。 |',
        '| R1-3 | P1 | `codec.ts` 把空金额存为零。 |',
      ]) +
      '\n\n</details>';
    const found = extractBlockingFindings(body);
    expect(found.length).toBe(3);
    expect(found.some((f) => f.excerpt.includes('R1-3'))).toBe(true);
  });
});

// Regression family for the current-statement boundary: repository paths,
// per-cell ids, trailing references and blockquoted folds.
describe('current-statement boundary family', () => {
  const fold = (en, zh) =>
    en +
    '\n\n<details>\n<summary>中文说明</summary>\n\n' +
    zh +
    '\n\n</details>';
  const hist = (h, rows) => h + '\n| --- | --- | --- |\n' + rows.join('\n');
  it('treats two different repository paths as different subjects', () => {
    for (const [left, right] of [
      ['scripts/build.js', 'packages/sdk-typescript/scripts/build.js'],
      ['./scripts/build.js', './packages/sdk-typescript/scripts/build.js'],
      ['./package.json', './packages/cli/package.json'],
      ['./package.json', 'packages/cli/package.json'],
      ['././package.json', './packages/cli/package.json'],
      ['./codec.ts', 'src/codec.ts'],
      ['/package.json', '/packages/cli/package.json'],
      ['.\\package.json', '.\\packages\\cli\\package.json'],
    ]) {
      expect(
        extractBlockingFindings(
          fold(
            '**[P1]** `' + left + '` ignores compile failures.',
            '**[P1]** `' + right + '` omits type declarations.',
          ),
        ).length,
        left + ' vs ' + right,
      ).toBe(2);
      if (!left.includes('\\')) {
        expect(
          extractBlockingFindings(
            fold(
              '**[P1]** ' + left + ' ignores compile failures.',
              '**[P1]** ' + right + ' omits type declarations.',
            ),
          ).length,
          'bare ' + left + ' vs ' + right,
        ).toBe(2);
      }
    }
    for (const [left, right] of [
      ['src/codec.ts', 'codec.ts'],
      ['./src/codec.ts', 'codec.ts'],
      ['./package.json', 'package.json'],
      ['packages/cli/./package.json', 'packages/cli/package.json'],
    ]) {
      expect(
        extractBlockingFindings(
          fold(
            '**[P1]** R2-1: `' + left + '` drops notes.',
            '**[P1]** R2-1: `' + right + '` 导出丢备注。',
          ),
        ).length,
        'same ' + left + ' vs ' + right,
      ).toBe(1);
    }
  });
  it('keeps the current id stated inside a description cell and drops lead-in ids when absent', () => {
    const body = fold(
      '| Severity | Finding |\n| --- | --- |\n| P1 | R1-8 已修复。R2-1: `codec.ts` 导出丢备注。 |',
      '| 严重度 | 发现 |\n| --- | --- |\n| P1 | R1-8 已修复。R2-2: `codec.ts` 重试重复下单。 |',
    );
    expect(extractBlockingFindings(body).length).toBe(2);

    // Without a current id, a lead-in id in a description cell must not merge
    // unrelated business findings across an unequal-length table.
    const tableNvm = fold(
      '| Severity | Finding |\n| --- | --- |\n' +
        '| P1 | R1-8 was fixed. Exporting invoices drops notes. |\n' +
        '| P1 | Saving settings loses keyboard focus. |',
      '| 严重度 | 发现 |\n| --- | --- |\n' +
        '| P1 | R1-8 已修复。重复导入会生成两份订单。 |',
    );
    expect(extractBlockingFindings(tableNvm).length).toBe(3);

    // One-sided lead-in on a true translation must not trigger an identity conflict.
    const oneSided = fold(
      '**[P1]** R1-8 was fixed. R2-1: `codec.ts` drops notes.',
      '**[P1]** R2-1: `codec.ts` 导出丢备注。',
    );
    expect(extractBlockingFindings(oneSided).length).toBe(1);
  });
  it('keeps text after mid-sentence parenthetical and inline references', () => {
    for (const [en, zh] of [
      [
        'In export (see R1-8), `export.ts` drops notes.',
        '重试时（另见 R1-8），`import.ts` 重复下单。',
      ],
      [
        'On retry (from previous round, see R1-8) `export.ts` drops notes.',
        '重试时（上轮问题，另见 R1-8）`import.ts` 重复下单。',
      ],
      [
        'On retry (in `export.ts`, see R1-8) drops notes.',
        '重试时（在 `import.ts` 中，另见 R1-8）重复下单。',
      ],
      [
        'On retry (details: see R1-8) `export.ts` drops notes.',
        '重试时（详情：另见 R1-8）`import.ts` 重复下单。',
      ],
      [
        '`export.ts` drops notes. Note: R1-8: fixed in `legacy.ts`.',
        '`import.ts` 重试重复下单。注：R1-8：已在 `legacy.ts` 修复。',
      ],
    ]) {
      expect(
        extractBlockingFindings(fold('**[P1]** ' + en, '**[P1]** ' + zh))
          .length,
        en,
      ).toBe(2);
    }
    expect(
      extractBlockingFindings(
        fold(
          '**[P1]** In export (see R1-8), `export.ts` `exportNotes` drops notes.',
          '**[P1]** 导出时（另见 R1-8），`export.ts` 的 `exportNotes` 丢备注。',
        ),
      ).length,
    ).toBe(1);
  });
  it('distinguishes attributive status adjectives and CJK verbs from completed-fix lead-ins', () => {
    for (const titleEn of [
      'Closed sessions in `export.ts` lose notes.',
      'Closed in background tabs in `export.ts` lose state. Users must reload.',
      'Fixed width table in `export.ts` overflows.',
      'Fixed in-memory cache in `export.ts` leaks.',
      'Resolved symlinks in `export.ts` escape root.',
      'Verified head check in `export.ts` skips detached HEAD.',
    ]) {
      const prose = fold(
        '**[P1]** R1-8 was fixed. R2-1: ' + titleEn,
        '**[P1]** R1-8 已修复。R2-2：`export.ts` 重试会重复创建订单。',
      );
      expect(extractBlockingFindings(prose).length, titleEn).toBe(2);
    }
    for (const titleZh of [
      '关闭会话时 `export.ts` 丢备注。',
      '已关闭的会话在 `export.ts` 丢备注。',
      '已修复缓存导致 `export.ts` 崩溃。',
    ]) {
      const prose = fold(
        '**[P1]** R1-8 was fixed. R2-1: `export.ts` drops notes.',
        '**[P1]** R1-8 已修复。R2-2：' + titleZh,
      );
      expect(extractBlockingFindings(prose).length, titleZh).toBe(2);
    }
    // Multiline plain and blockquoted list items keep their indented continuations.
    for (const prefix of ['', '> ']) {
      const multi = fold(
        prefix +
          '- **[P1]** R1-8 was fixed.\n' +
          prefix +
          '  R2-1: Closed sessions in `export.ts` lose notes.',
        prefix +
          '- **[P1]** R1-8 已修复。\n' +
          prefix +
          '  R2-2: `export.ts` 重试重复下单。',
      );
      expect(extractBlockingFindings(multi).length, prefix || 'plain').toBe(2);
    }
    // Identifiers starting with `P1` (`P100`) are not severity labels.
    expect(
      extractBlockingFindings(
        fold(
          '| Severity | Finding |\n| --- | --- |\n| P1 | P100-err fails in export. |',
          '| 严重度 | 发现 |\n| --- | --- |\n| P1 | P100-err 在导出时失败。 |',
        ),
      ).length,
    ).toBe(1);
    expect(
      extractBlockingFindings(
        fold(
          '| Severity | Finding |\n| --- | --- |\n| P1 | P100-err fails in export. |',
          '| 严重度 | 发现 |\n| --- | --- |\n| P1 | P200-err 在导入时失败。 |',
        ),
      ).length,
    ).toBe(2);
  });
  it('never lets a trailing reference decide the current id', () => {
    for (const [en, zh] of [
      ['See also R1-8: fixed last round.', '另见 R1-8：上轮已修复。'],
      ['See also R1-8.', '另见 R1-8。'],
    ]) {
      const body = fold(
        '**[P1]** `export.ts` drops notes. ' + en,
        '**[P1]** `import.ts` 重试重复下单。' + zh,
      );
      expect(extractBlockingFindings(body).length, en).toBe(2);
    }
  });
  it('truncates a reference tail only when it names an earlier item', () => {
    // Unequal counts: the equal-length mirror pass must not pair by position.
    for (const [en, zh] of [
      [
        'Reviewers cannot see `codec.ts` `parseNotes` after export.',
        '导出后审阅者看不到 `codec.ts` 的 `parseNotes` 备注。',
      ],
      [
        'The `refField` of `codec.ts` is dropped.',
        '`codec.ts` 的 `refField` 字段被丢弃。',
      ],
    ]) {
      const body = fold(
        '**[P1]** ' + en + '\n\n**[P1]** `other.ts` retries duplicate orders.',
        '**[P1]** ' + zh,
      );
      expect(extractBlockingFindings(body).length, en).toBe(2);
    }
  });
  it('keeps the enclosing history heading inside a blockquote', () => {
    const q = (x) =>
      x
        .split('\n')
        .map((l) => '> ' + l)
        .join('\n');
    const body =
      '> ## Previous findings (still open)\n>\n' +
      q(
        hist('| Previous finding | Severity | Finding |', [
          '| R1-1 | P1 | `codec.ts` drops notes. |',
          '| R1-2 | P1 | `codec.ts` retry duplicates. |',
        ]),
      ) +
      '\n>\n> <details>\n> <summary>中文说明</summary>\n>\n' +
      q(
        hist('| 历史发现 | 严重度 | 发现 |', [
          '| R1-2 | P1 | `codec.ts` 重试重复创建订单。 |',
          '| R1-3 | P1 | `codec.ts` 把空金额存为零。 |',
        ]),
      ) +
      '\n>\n> </details>';
    const found = extractBlockingFindings(body);
    expect(found.length).toBe(3);
    expect(found.some((f) => f.excerpt.includes('R1-3'))).toBe(true);
  });
  it('splits independent blocking continuations and nested sub-items across both list paths', () => {
    for (const sev of [
      'P1: ',
      'P1：',
      'P1 - ',
      'P0: ',
      'Critical: ',
      'Blocker: ',
      '[P1] ',
      '**[P1]** ',
      '`[P1]` ',
      '**P1** ',
      'Severity: P1 — ',
      '优先级：P1 - ',
      '【P1】',
      '［P1］',
    ]) {
      const item2 = sev + 'R2-2: `import.ts` retries duplicate orders.';
      // Plain list + hard line break + indented independent blocking continuation.
      const plain = extractBlockingFindings(
        '- **[P1]** R2-1: `export.ts` drops notes.  \n  ' + item2,
      );
      expect(plain.length, 'plain:' + sev).toBe(2);
      expect(
        plain.some((f) => f.excerpt.includes('R2-2')),
        'plain-r22:' + sev,
      ).toBe(true);

      // ### Blockers + indented blocking sub-item (2-space and tab).
      for (const indent of ['  - ', '\t- ']) {
        const sub = extractBlockingFindings(
          '### Blockers\n\n- [P1] R2-1: `export.ts` drops notes.\n' +
            indent +
            item2,
        );
        expect(sub.length, 'sub:' + indent + sev).toBe(2);
        expect(
          sub.some((f) => f.excerpt.includes('R2-2')),
          'sub-r22:' + indent + sev,
        ).toBe(true);
      }

      // ### Blockers + hard-break indented non-list continuation.
      const blockersHb = extractBlockingFindings(
        '### Blockers\n\n- [P1] R2-1: `export.ts` drops notes.  \n  ' + item2,
      );
      expect(blockersHb.length, 'blockersHb:' + sev).toBe(2);
    }

    // Standalone blocker before a list under ### Blockers is kept alongside untagged list items.
    const preList = extractBlockingFindings(
      '### Blockers\n\nP1: R2-1: `export.ts` drops notes.\n\n- [P1] R2-2: `import.ts` retries duplicate orders.\n- R2-3: `sync.ts` drops cursor.',
    );
    expect(preList.length).toBe(3);

    // Ordinary repro details and bare severity annotations stay attached to their parent item.
    for (const detail of [
      '  Repro: run export and inspect output.',
      '  - Repro: run export and inspect output.',
      '  - Severity: P1',
      '  - **Severity:** P1',
      '  - Severity: [P1]',
      '  - 优先级：P1',
      '  Severity: P1',
      '  P1:',
    ]) {
      expect(
        extractBlockingFindings(
          '- **[P1]** R2-1: `export.ts` drops notes.  \n' + detail,
        ).length,
        'plain-keep:' + detail,
      ).toBe(1);
      expect(
        extractBlockingFindings(
          '### Blockers\n\n- [P1] R2-1: `export.ts` drops notes.\n' + detail,
        ).length,
        'blockers-keep:' + detail,
      ).toBe(1);
    }

    // An untagged parent with a child `- Severity: P1` still reports 1 finding.
    expect(
      extractBlockingFindings(
        '- R2-1: `export.ts` drops notes.\n  - Severity: P1',
      ).length,
    ).toBe(1);

    // A `[P1]` ATX heading immediately after a `### Blockers` list terminates
    // that list instead of pulling later non-blocking bullets into it.
    expect(
      extractBlockingFindings(
        '### Blockers\n- [P1] R2-1: `export.ts` drops notes.\n### [P1] R2-2: `import.ts` retries duplicate orders.\n- Non-blocking note',
      ).length,
    ).toBe(2);
  });
  it('splits bare-tag sub-items with deeper continuations, keeps repro steps out of pairing, and spans multi-paragraph blocker intros', () => {
    // 1. Bare severity tag on a sub-item line with its finding body on a deeper
    //    continuation line (including `P1:` / `P0:` and blank-line separated).
    for (const tag of ['[P1]', 'P1:', 'P0:', 'Severity: P1', '【P1】']) {
      const found = extractBlockingFindings(
        '- **[P1]** R2-1: `export.ts` drops notes.\n  - ' +
          tag +
          '\n    R2-2: `import.ts` retries duplicate orders.',
      );
      expect(found.length, 'bare-sub:' + tag).toBe(2);
      expect(
        found.some((f) => f.excerpt.includes('R2-2')),
        'bare-sub-excerpt:' + tag,
      ).toBe(true);
    }
    expect(
      extractBlockingFindings(
        '- **[P1]** R2-1: `export.ts` drops notes.\n  - [P1]\n\n    R2-2: `import.ts` retries duplicate orders.',
      ).length,
    ).toBe(2);
    // Bilingual bare `P1:` sub-items carrying distinct next-line ids must not merge.
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** R2-1: `export.ts` drops notes.\n  - P1:\n    R2-2: `import.ts` retries duplicate orders.',
          '- **[P1]** R2-1: `export.ts` 导出丢备注。\n  - P1:\n    R2-3: `other.ts` 覆盖缓存。',
        ),
      ).length,
    ).toBe(3);

    // 2. Shared repro steps / generic test commands never merge distinct defects,
    //    while matching true translations still merge to 1.
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** `export.ts` drops notes.\n  - Repro: run `pnpm test`',
          '- **[P1]** `import.ts` 重试重复下单。\n  - 复现：运行 `pnpm test`',
        ),
      ).length,
    ).toBe(2);
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** `export.ts` returns `merge-ready` while dropping notes.',
          '- **[P1]** `import.ts` 重试重复下单时仍返回 `merge-ready`。',
        ),
      ).length,
    ).toBe(2);
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** `export.ts` `exportNotes` drops notes.\n  - Repro: run `pnpm test`',
          '- **[P1]** `export.ts` `exportNotes` 导出丢备注。\n  - 复现：运行 `pnpm test`',
        ),
      ).length,
    ).toBe(1);

    // 3. Multi-paragraph standalone blockers under `### Blockers` preserve the
    //    heading scope for following untagged list items without pulling in
    //    later non-blocking sections.
    const multiPara = extractBlockingFindings(
      '### Blockers\n\nP1: R2-1: `export.ts` drops notes.\n\nP1: R2-2: `import.ts` retries duplicate orders.\n\n- R2-3: `sync.ts` drops cursor.',
    );
    expect(multiPara.length).toBe(3);
    expect(multiPara.some((f) => f.excerpt.includes('R2-3'))).toBe(true);
    expect(
      extractBlockingFindings(
        '### Blockers\n\nP1: R2-1: `export.ts` drops notes.\n\nNon-blocking nits:\n\n- Rename `foo` to `bar`.',
      ).length,
    ).toBe(1);

    // 4. Repro steps citing mid-sentence `[P1]` UI text and trailing repro
    //    bullets after a blocker paragraph stay with the preceding finding,
    //    while `Observed: [P1] R2-2: …`, `Repro: **[P1]** …`, nested location
    //    bullets (`File:`/`文件：`), failing commands in defect bodies
    //    (`npm run build` vs `npm test`), and colon-ending business defect
    //    parents are preserved.
    expect(
      extractBlockingFindings(
        '- **[P1]** R2-1: `export.ts` drops notes.\n  - Repro: click the [P1] filter in the UI.',
      ).length,
    ).toBe(1);
    expect(
      extractBlockingFindings(
        '### Blockers\n\nP1: R2-1: `export.ts` drops notes.\n\n- Repro: run `pnpm test`',
      ).length,
    ).toBe(1);
    expect(
      extractBlockingFindings(
        '- **[P1]** R2-1: `export.ts` drops notes.\n  - Observed: [P1] R2-2: `import.ts` retries duplicate orders.',
      ).length,
    ).toBe(2);
    expect(
      extractBlockingFindings(
        '- **[P1]** R2-1: `export.ts` drops notes.\n  - Repro: **[P1]** `import.ts` retries duplicate orders.',
      ).length,
    ).toBe(2);
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** Exporting invoices drops notes.\n  - File: `export.ts`',
          '- **[P1]** 重试导入重复下单。\n  - 文件：`import.ts`',
        ),
      ).length,
    ).toBe(2);
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** Exporting invoices via `exportNotes` drops notes.\n  - Repro:\n    1. Run `pnpm test`\n  - File: `export.ts`',
          '- **[P1]** `exportNotes` 导出发票丢备注。\n  - 复现：\n    1. 运行 `pnpm test`\n  - 文件：`export.ts`',
        ),
      ).length,
    ).toBe(1);
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** `npm run build` produces an empty package.',
          '- **[P1]** `npm test` 跳过全部测试。',
        ),
      ).length,
    ).toBe(2);
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** `npm run build` produces an empty package.',
          '- **[P1]** `npm run build` 生成空包。',
        ),
      ).length,
    ).toBe(1);
    expect(
      extractBlockingFindings(
        '### Blockers\n\n- Exporting invoices deletes customer notes:\n  - [P1] R2-2: `import.ts` retries duplicate orders.',
      ).length,
    ).toBe(2);
    expect(
      extractBlockingFindings(
        '### Blockers\n\n- `export.ts` drops notes when payload is empty:\n  - [P1] R2-2: `import.ts` retries duplicate orders.',
      ).length,
    ).toBe(2);
  });
});

describe('review 6104037283 (R2-1, R2-4, R2-5, R1-1/3/4/5/10/12) witnesses', () => {
  const fold = (en, zh) =>
    en +
    '\n\n<details>\n<summary>中文说明</summary>\n\n' +
    zh +
    '\n\n</details>';

  it('R2-1: exempts real CI verify passed reports and running notices while keeping findings/blocked reports in scope', () => {
    const passedReport = [
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-run=46276507368 -->',
      '<!-- qwen-triage:verify-head=' + HEAD + ' -->',
      '',
      '**Sandboxed verification: ✅ passed** - [workflow run](https://github.com/QwenLM/qwen-code/actions/runs/46276507368)',
      '',
      '- [P1] R2-1: verified not reproduced on head.',
      '',
      '— _Qwen Code · sandboxed verification_',
    ].join('\n');
    const runningNotice = [
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-state=running -->',
      '<!-- qwen-triage:verify-run=46271422277 -->',
      '',
      'Sandboxed verification started (checking [P1] items).',
    ].join('\n');
    const findingsReport = [
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-run=46276507369 -->',
      '',
      '**Sandboxed verification: ✅ passed with findings** - [workflow run](https://github.com/QwenLM/qwen-code/actions/runs/46276507369)',
      '',
      '- [P1] R2-1: `export.ts` still drops notes.',
      '',
      '— _Qwen Code · sandboxed verification_',
    ].join('\n');
    const blockedReport = [
      '<!-- qwen-triage:verify -->',
      '<!-- qwen-triage:verify-run=46276507370 -->',
      '',
      'Verdict: blocked',
      '',
      '- [P1] R2-2: `import.ts` duplicates orders.',
      '',
      '— _Qwen Code · sandboxed verification_',
    ].join('\n');

    const res = extractBlockingReviewItems({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 4,
      issueComments: [
        {
          author: 'qwen-code-review-bot',
          association: 'MEMBER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-100001',
          body: passedReport,
        },
        {
          author: 'qwen-code-review-bot',
          association: 'MEMBER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-100002',
          body: runningNotice,
        },
        {
          author: 'qwen-code-review-bot',
          association: 'MEMBER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-100003',
          body: findingsReport,
        },
        {
          author: 'qwen-code-review-bot',
          association: 'MEMBER',
          url: 'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-100004',
          body: blockedReport,
        },
      ],
    });
    expect(res.errors).toEqual([]);
    expect(res.items.map((x) => x.url)).toEqual([
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-100003',
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-100004',
    ]);
  });

  it('R1-4: ignores fenced pasted checker diagnostics and enforces trailing non-digit boundaries on comment anchors', () => {
    const url =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7239376491';
    const reviewText = JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 1,
      issueComments: [
        {
          author: 'maintainer-a',
          association: 'MEMBER',
          url,
          body: '**[P1]** `export.ts` drops notes.',
        },
      ],
    });
    const assertions = JSON.stringify({
      pass: 4,
      fail: 0,
      total: 4,
      reviewCoverage: [
        {
          url,
          status: 'not-reproduced',
          evidence: 'verified on head',
        },
      ],
    });
    // Fenced pasted checker error lines must NOT satisfy the citation gate.
    for (const pasted of [
      `\`\`\`\n  error merge-ready omits resolved blocking issue-comment ${url}\n\`\`\``,
      `\`\`\`\n  warn assertions.json reviewCoverage omits open blocking issue-comment ${url}\n\`\`\``,
      `\`\`\`\n  error merge-ready cannot dismiss open blocking issue-comment ${url} as no-defect-claimed\n\`\`\``,
      // Extended ID (trailing digit `9`) must NOT satisfy the shorter ID.
      `Verified https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-72393764919: not-reproduced.`,
    ]) {
      const checkRes = checkArtifacts({
        files: validFiles({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n${pasted}\n\n## Methodology\n\n**Boundary.** Container.\n`,
          assertions,
        }),
        evidence: ['01-ab.png'],
        reviewThreadsText: reviewText,
      });
      expect(checkRes.errors.length, pasted).toBeGreaterThan(0);
      expect(checkRes.errors.join('\n'), pasted).toMatch(
        /report\.md does not reference verified blocking/,
      );
    }
  });

  it('R1-12 & R1-10: refuses open-blocker no-defect-claimed regardless of authorship, without borrowing measurements from another comment', () => {
    const blockerUrl =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7239376491';
    const replyUrl =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7239531608';

    // End-to-end via CLI main() with host --context declaring PR author = wenshao:
    // wenshao's own open [P1] review CANNOT be dismissed with no-defect-claimed.
    const base = mkdtempSync(join(tmpdir(), 'verify-pr-r1-12-'));
    tmpDirs.push(base);
    const revText = JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 1,
      issueComments: [
        {
          author: 'wenshao',
          association: 'OWNER',
          url: blockerUrl,
          body: '**[P1]** `export.ts` drops notes.',
        },
      ],
    });
    const revSha = createHash('sha256').update(revText).digest('hex');
    const revPath = join(base, 'review-threads.json');
    writeFileSync(revPath, revText);
    const ctxText = JSON.stringify({
      repo: 'QwenLM/qwen-code',
      pr: 18609,
      headRefOid: HEAD,
      author: { login: 'wenshao' },
      reviewSha256: revSha,
      fidelityTriggerPaths: [],
      trustClassification: TRUSTED_OWNER_TC,
    });
    const ctxSha = createHash('sha256').update(ctxText).digest('hex');
    const ctxPath = join(base, 'pr.json');
    writeFileSync(ctxPath, ctxText);
    const artDir = makeArtifactDir(
      validFiles({
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          reviewCoverage: [
            {
              url: blockerUrl,
              status: 'no-defect-claimed',
              reason: 'addressed by design',
            },
          ],
        }),
      }),
      ['01-ab.png'],
    );
    const cliSameAuthor = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--context',
        ctxPath,
        '--context-sha256',
        ctxSha,
        '--review-threads',
        revPath,
        '--review-threads-sha256',
        revSha,
        artDir,
      ],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(cliSameAuthor.status, cliSameAuthor.stdout).toBe(1);
    expect(cliSameAuthor.stdout).toMatch(
      /merge-ready cannot dismiss open blocking/,
    );

    // The refusal does not depend on any authorship field (no fail-open).
    const nullAuthorRes = checkArtifacts({
      files: validFiles({
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          reviewCoverage: [
            {
              url: blockerUrl,
              status: 'no-defect-claimed',
              reason: 'self-referencing ' + blockerUrl,
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: revText,
    });
    expect(nullAuthorRes.errors.length).toBeGreaterThan(0);
    expect(nullAuthorRes.errors.join('\n')).toMatch(
      /merge-ready cannot dismiss open blocking/,
    );

    // Verification of another comment does not waive this comment's finding.
    const twoCommentsRev = JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 2,
      issueComments: [
        {
          author: 'wenshao',
          association: 'OWNER',
          url: blockerUrl,
          body: '**[P1]** `export.ts` drops notes.',
        },
        {
          author: 'wenshao',
          association: 'OWNER',
          url: replyUrl,
          body: 'Fixed [P1] from previous comment.',
        },
      ],
    });
    const dedupedRes = checkArtifacts({
      files: validFiles({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\nVerified ${blockerUrl}: not-reproduced.\n\n## Methodology\n\n**Boundary.** Container.\n`,
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          reviewCoverage: [
            {
              url: blockerUrl,
              status: 'not-reproduced',
              evidence: 'verified on head',
            },
            {
              url: replyUrl,
              status: 'no-defect-claimed',
              reason: 'author fix-summary reply to issuecomment-7239376491',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: twoCommentsRev,
    });
    expect(dedupedRes.errors.join('\n')).toMatch(
      /merge-ready cannot dismiss open blocking/,
    );
  });

  it('R1-3: refuses merge-ready when a bound host --context snapshot omits reviewSha256 (and warns on inconclusive)', () => {
    const base = mkdtempSync(join(tmpdir(), 'verify-pr-r1-3-'));
    tmpDirs.push(base);
    const legacyCtxText = JSON.stringify({
      repo: 'QwenLM/qwen-code',
      pr: 18609,
      headRefOid: HEAD,
    });
    const legacyCtxSha = createHash('sha256')
      .update(legacyCtxText)
      .digest('hex');
    const legacyCtxPath = join(base, 'legacy-pr.json');
    writeFileSync(legacyCtxPath, legacyCtxText);

    const mergeDir = makeArtifactDir(validFiles(), ['01-ab.png']);
    const refused = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--context',
        legacyCtxPath,
        '--context-sha256',
        legacyCtxSha,
        mergeDir,
      ],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(refused.status).toBe(1);
    expect(refused.stdout).toMatch(/predates reviewSha256/);

    const incDir = makeArtifactDir(
      validFiles({
        verdict: 'inconclusive\n',
        report: `Verdict: inconclusive · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** Container.\n`,
      }),
      ['01-ab.png'],
    );
    const warned = spawnSync(
      process.execPath,
      [
        SCRIPT,
        '--context',
        legacyCtxPath,
        '--context-sha256',
        legacyCtxSha,
        incDir,
      ],
      { encoding: 'utf8', env: { ...process.env, QWEN_VERIFY_CONTEXT: '' } },
    );
    expect(warned.status, warned.stdout + warned.stderr).toBe(0);
    expect(warned.stdout).toMatch(/predates reviewSha256/);
  });

  it('R1-1: extracts emoji/dotted tags, preserves zero-bearing defect prose, handles ### Blockers intros before tables/<details>/- None, and distinguishes category headers from business defect parents', () => {
    expect(extractBlockingFindings('🔴 P1 — maintainer blocker')).toHaveLength(
      1,
    );
    expect(extractBlockingFindings('❗ P1: maintainer blocker')).toHaveLength(
      1,
    );
    expect(extractBlockingFindings('P1. maintainer blocker')).toHaveLength(1);
    expect(extractBlockingFindings('P1.5 is not a blocker')).toHaveLength(0);
    expect(
      extractBlockingFindings('### 🚧 Blockers\n\n- bug a\n- bug b'),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings('- **Severity: P1** — cache hits: 0'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('- [P1] R2-1: retry reports cache hits (0)'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '### Blockers\n\nTwo issues:\n\n| Severity | Detail |\n| --- | --- |\n| P1 | Drops FIFO |',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '### Blockers\n\nSee below:\n\n<details>\n<summary>Details</summary>\n\n- [P1] Real bug\n\n</details>',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('### Blockers\n\nChecked:\n\n- None'),
    ).toHaveLength(0);
    // Short category header over >=2 nested [P1] items yields 2, while
    // colon-ending business defect parent stays preserved (2).
    expect(
      extractBlockingFindings(
        '### Blockers\n\n- Export issues:\n  - [P1] R2-1: `export.ts` drops notes.\n  - [P1] R2-2: `import.ts` retries duplicate orders.',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '### Blockers\n\n- Exporting invoices deletes customer notes:\n  - [P1] R2-2: `import.ts` retries duplicate orders.',
      ),
    ).toHaveLength(2);
  });

  it('R1-5: never merges unrelated findings sharing only a generic project command or Expected:/预期： sub-line while keeping disjoint broken commands distinct', () => {
    // Unequal counts (2 English + 1 independent Chinese defect) sharing only
    // `Expected: pnpm run test:unit` / `预期：pnpm run test:unit` must yield 3.
    const body = fold(
      [
        '- **[P1]** Exporting invoices drops notes.',
        '  - Expected: `pnpm run test:unit` passes.',
        '- **[P1]** Saving settings loses keyboard focus.',
      ].join('\n'),
      [
        '- **[P1]** 重复导入生成两份订单。',
        '  - 预期：`pnpm run test:unit` 通过。',
      ].join('\n'),
    );
    expect(extractBlockingFindings(body).length).toBe(3);
    // Even without an `Expected:` prefix, sharing only a generic project
    // command (`pnpm run test:unit`) must not trigger a Pass-1 merge.
    const bodyDirect = fold(
      [
        '- **[P1]** Exporting invoices drops notes (check via `pnpm run test:unit`).',
        '- **[P1]** Saving settings loses keyboard focus.',
      ].join('\n'),
      '- **[P1]** 重复导入生成两份订单（通过 `pnpm run test:unit` 检查）。',
    );
    expect(extractBlockingFindings(bodyDirect).length).toBe(3);
    // Disjoint broken commands in defect bodies still stay distinct, and equal
    // broken commands in a 1-to-1 mirror still pair cleanly.
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** `npm run build` produces an empty package.',
          '- **[P1]** `npm test` 跳过全部测试。',
        ),
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** `npm run build` produces an empty package.',
          '- **[P1]** `npm run build` 生成空包。',
        ),
      ),
    ).toHaveLength(1);
  });

  it('R2-4, R2-5 & R1-10: handles reviewCount > 100 with non-full reviewBodies, issueCommentCount > 100 Not-covered disclosure, thread commentCount hard truncation, and resolved-thread no-defect-claimed rationale', () => {
    // 1. reviewCount: 150 with complete small reviewBodies (excess bot reviews):
    //    R3-5 requires Not covered disclosure across every window-truncation
    //    channel — refused if undisclosed, allowed once disclosed (prose or
    //    structured assertions.json notCovered).
    const excessBotReviews = JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 150,
      reviewBodies: [],
      issueCommentCount: 2,
      issueComments: [],
    });
    const res150Undisclosed = checkArtifacts({
      files: validFiles(),
      evidence: ['01-ab.png'],
      reviewThreadsText: excessBotReviews,
    });
    expect(res150Undisclosed.errors.length).toBeGreaterThan(0);
    expect(res150Undisclosed.errors.join('\n')).toMatch(/notCovered/);
    expect(res150Undisclosed.warnings.join('\n')).toMatch(/reviews truncated/);

    const res150Disclosed = checkArtifacts({
      files: validFiles({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Not covered\n\nOnly the latest 100 formal reviews were snapshotted (150 total).\n\n## Methodology\n\n**Boundary.** Container.\n`,
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: excessBotReviews,
    });
    // R2-4 (round 5): prose alone is advisory; only the structured entry passes.
    expect(res150Disclosed.errors.join('\n')).toMatch(/notCovered/);
    expect(res150Disclosed.warnings.join('\n')).toMatch(/reviews truncated/);

    const res150Structured = checkArtifacts({
      files: validFiles({
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          transform: 'none',
          notCovered: [
            {
              kind: 'reviews',
              detail: '150 formal reviews total; latest 100 snapshotted',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: excessBotReviews,
    });
    expect(res150Structured.errors).toEqual([]);

    // 2. issueCommentCount: 104 without Not covered disclosure -> refused; with disclosure -> allowed!
    const issue104 = JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 104,
      issueComments: [],
    });
    const res104Undisclosed = checkArtifacts({
      files: validFiles(),
      evidence: ['01-ab.png'],
      reviewThreadsText: issue104,
    });
    expect(res104Undisclosed.errors.length).toBeGreaterThan(0);
    expect(res104Undisclosed.errors.join('\n')).toMatch(/notCovered/);

    const res104Elsewhere = checkArtifacts({
      files: validFiles({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Verification\n\nTested truncation handling.\n\n## Not covered\n\nNone.\n\n## Methodology\n\n**Boundary.** Container.\n`,
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: issue104,
    });
    expect(res104Elsewhere.errors.length).toBeGreaterThan(0);
    expect(res104Elsewhere.errors.join('\n')).toMatch(/notCovered/);

    const res104Disclosed = checkArtifacts({
      files: validFiles({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Not covered\n\nOnly the latest 100 top-level comments were snapshotted (104 total).\n\n## Methodology\n\n**Boundary.** Container.\n`,
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: issue104,
    });
    // R2-4 (round 5): prose alone is advisory; the structured entry below passes.
    expect(res104Disclosed.errors.join('\n')).toMatch(/notCovered/);

    // 3. Per-thread commentCount > comments.length -> hard refusal (degrade to inconclusive, no unsatisfiable paginated-audit prompt).
    const threadTrunc = JSON.stringify({
      threads: [
        {
          path: 'src/a.ts',
          line: 10,
          resolved: false,
          commentCount: 55,
          comments: [
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r100001',
              author: 'm',
              association: 'MEMBER',
              body: 'looks fine',
            },
          ],
        },
      ],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 0,
      issueComments: [],
    });
    const resThreadTrunc = checkArtifacts({
      files: validFiles(),
      evidence: ['01-ab.png'],
      reviewThreadsText: threadTrunc,
    });
    expect(resThreadTrunc.errors.length).toBeGreaterThan(0);
    expect(resThreadTrunc.errors.join('\n')).toMatch(
      /degrade verdict to inconclusive/,
    );
    expect(resThreadTrunc.errors.join('\n')).not.toMatch(
      /audit the full paginated review history/,
    );

    // 4. R2-5 & R1-10: resolved maintainer blocking thread with no-defect-claimed
    //    requires a resolving-commit OID in reason or a published citation in report.md.
    const resolvedUrl =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r200001';
    const resolvedThreadRev = JSON.stringify({
      threads: [
        {
          path: 'src/codec.ts',
          line: 12,
          resolved: true,
          commentCount: 1,
          comments: [
            {
              url: resolvedUrl,
              author: 'maintainer-b',
              association: 'MEMBER',
              body: '**[P1]** `codec.ts` drops notes.',
            },
          ],
        },
      ],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 0,
      issueComments: [],
    });
    const bareDismiss = checkArtifacts({
      files: validFiles({
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          reviewCoverage: [
            {
              url: resolvedUrl,
              status: 'no-defect-claimed',
              reason: 'looks fixed',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: resolvedThreadRev,
    });
    expect(bareDismiss.errors.length).toBeGreaterThan(0);
    expect(bareDismiss.errors.join('\n')).toMatch(/resolving-commit OID/);

    const oidDismiss = checkArtifacts({
      files: validFiles({
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          transform: 'none',
          reviewCoverage: [
            {
              url: resolvedUrl,
              status: 'no-defect-claimed',
              reason: 'resolved in commit 9a77864b and verified',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: resolvedThreadRev,
    });
    expect(oidDismiss.errors).toEqual([]);

    // 5. R2-5: a resolved thread whose blocking comment belongs to a standing
    //    CHANGES_REQUESTED review is reclassified as open (refuses no-defect-claimed
    //    even with a commit OID).
    const crUrl =
      'https://github.com/QwenLM/qwen-code/pull/18609#pullrequestreview-900001';
    const standingCrResolvedRev = JSON.stringify({
      threads: [
        {
          path: 'src/codec.ts',
          line: 12,
          resolved: true,
          commentCount: 1,
          comments: [
            {
              url: resolvedUrl,
              review: crUrl,
              author: 'maintainer-b',
              association: 'MEMBER',
              body: '**[P1]** `codec.ts` drops notes.',
            },
          ],
        },
      ],
      changeRequests: [
        {
          url: crUrl,
          author: 'maintainer-b',
          association: 'MEMBER',
          body: 'Please address inline comment.',
        },
      ],
      reviewCount: 1,
      reviewBodies: [],
      issueCommentCount: 0,
      issueComments: [],
    });
    const standingCrRes = checkArtifacts({
      files: validFiles({
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          reviewCoverage: [
            {
              url: resolvedUrl,
              status: 'no-defect-claimed',
              reason: 'resolved in commit 9a77864b',
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: standingCrResolvedRev,
    });
    expect(standingCrRes.errors.length).toBeGreaterThan(0);
    expect(standingCrRes.errors.join('\n')).toMatch(
      /merge-ready cannot dismiss open blocking/,
    );
  });
});

describe('review 6105497074 (R3-2, R1-1/4/5, R2-4, R3-4/5/6) witnesses', () => {
  const fold = (en, zh) =>
    en +
    '\n\n<details>\n<summary>中文说明</summary>\n\n' +
    zh +
    '\n\n</details>';

  it('R3-2: evaluates long emoji/alert runs in linear time without ReDoS backtracking', () => {
    const t0 = Date.now();
    expect(hasBlockingSeverityTag('🎉'.repeat(40))).toBe(false);
    expect(hasBlockingSeverityTag('❗'.repeat(40))).toBe(false);
    expect(hasBlockingSeverityTag('⚠ '.repeat(40))).toBe(false);
    expect(hasBlockingSeverityTag('🔴❗⚠'.repeat(20))).toBe(false);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(extractBlockingFindings('🔴 P1 — maintainer blocker')).toHaveLength(
      1,
    );
  });

  it('R1-1: closes list-first-child fence, 4-space paragraph fence, linked severity cell, emphasized history heading and mixed fullwidth tags', () => {
    // 1. List-item first-child fenced code block hides pasted `[P1]` code, and
    //    under `### Blockers` does not turn the heading into a phantom finding.
    expect(
      extractBlockingFindings('- ```\n  [P1] pasted code line\n  ```'),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings(
        '### Blockers\n\n- ```\n  [P1] pasted code line\n  ```',
      ),
    ).toHaveLength(0);
    // 2. 4-space indented ``` immediately following a paragraph is paragraph text, not a fence.
    expect(
      extractBlockingFindings(
        'Prose:\n    ```\n    [P1] rendered as paragraph\n    ```',
      ),
    ).toHaveLength(1);
    // 3. Linked severity cell in a table extracts 1; same table inside a fence extracts 0.
    expect(
      extractBlockingFindings(
        '| Severity | Desc |\n| --- | --- |\n| [P1](https://example.com/x) | real blocker |',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '```\n| Severity | Desc |\n| --- | --- |\n| [P1](https://example.com/x) | real blocker |\n```',
      ),
    ).toHaveLength(0);
    // 4. Emphasized `## **Previous findings**` opens the historical section so fixed rows are skipped.
    expect(
      extractBlockingFindings(
        '## **Previous findings**\n\n| ID | Severity | Status | Finding |\n| --- | --- | --- | --- |\n| R1-1 | P1 | fixed | `a.ts` |\n| R1-2 | P1 | reopened | `b.ts` |',
      ),
    ).toHaveLength(1);
    // 5. Mixed fullwidth IME spellings (`［P１］`, `［Ｃｒｉｔｉｃａｌ］`) extract as blocking.
    expect(extractBlockingFindings('［P１］ `a.ts` drops notes')).toHaveLength(
      1,
    );
    expect(
      extractBlockingFindings('［Ｃｒｉｔｉｃａｌ］ `b.ts` crashes'),
    ).toHaveLength(1);
  });

  it('R1-5: rejects bare R2/P2 pairing tokens, handles CJK `已被修复`, and preserves code-span opening backticks after colon-id unwrap', () => {
    // (a) Bare `R2` and `P2` must not pair an independent fold P1 with main P1s.
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** Exporting invoices drops notes (seen in R2, see P2).\n- **[P1]** Saving settings loses keyboard focus.',
          '- **[P1]** 重复导入生成两份订单（见 R2、P2）。',
        ),
      ),
    ).toHaveLength(3);
    // (b) `R1-8 已被修复。` strips the historical lead-in so R2-1 keeps its identity.
    expect(
      extractBlockingFindings(
        fold(
          '**[P1]** R1-8 was fixed. R2-1: `codec.ts` drops notes.',
          '**[P1]** R1-8 已被修复。R2-1：`codec.ts` 导出丢备注。',
        ),
      ),
    ).toHaveLength(1);
    // (c) `**[P1] R2-1:** `useRetry` and `cache` ...` keeps the opening backtick.
    expect(
      extractBlockingFindings(
        fold(
          '**[P1] R2-1:** `useRetry` and `cache` drop notes.',
          '**[P1]** `useRetry` 与 `cache` 丢备注。',
        ),
      ),
    ).toHaveLength(1);
  });

  it('R1-4: records comment.review in knownUrls and bounds enclosing headings to immediately preceding heading lines', () => {
    const ownUrl =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7239376491';
    const foreignReviewUrl =
      'https://github.com/QwenLM/qwen-code/pull/18609#pullrequestreview-3000000123';
    const threadCommentUrl =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r1000000001';
    const extracted = extractBlockingReviewItems({
      threads: [
        {
          path: 'src/a.ts',
          line: 1,
          resolved: false,
          commentCount: 1,
          comments: [
            {
              url: threadCommentUrl,
              review: foreignReviewUrl,
              author: 'm',
              association: 'MEMBER',
              body: 'looks fine',
            },
          ],
        },
      ],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 1,
      issueComments: [
        {
          author: 'm',
          association: 'MEMBER',
          url: ownUrl,
          body: '- **[P1]** `a.ts` drops notes.\n- **[P1]** `b.ts` retries.',
        },
      ],
    });
    expect(extracted.knownUrls).toContain(foreignReviewUrl);
    // (a) Bare `review 3000000123 finding 2` is now recognized as foreign.
    const reportForeign = `Checked ${ownUrl} (finding 1).\n\nVerified review 3000000123 finding 2: not-reproduced.\n`;
    expect(
      reportMentionsReviewFinding(reportForeign, ownUrl, 2, 2, {
        knownUrls: extracted.knownUrls,
      }),
    ).toBe(false);

    // (b) Heading several paragraphs above a bare URL must NOT donate numbers,
    //     while an immediately preceding heading (`### Finding 2 of 2\n\nCitation: <url>`) still does.
    const distantHeading = [
      '### Round 2 re-review of review A — findings 1 and 2',
      '',
      'First unrelated paragraph.',
      '',
      'Second unrelated paragraph.',
      '',
      `See ${ownUrl}.`,
    ].join('\n');
    expect(
      reportMentionsReviewFinding(distantHeading, ownUrl, 1, 2, {
        knownUrls: extracted.knownUrls,
      }),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `### Finding 2 of 2\n\nCitation: ${ownUrl}\n`,
        ownUrl,
        2,
        2,
        { knownUrls: extracted.knownUrls },
      ),
    ).toBe(true);
  });

  it('R2-4 & R3-4: rejects unrelated log truncation under Not covered, accepts nested subheading disclosure, and rejects date/hex-word OIDs on resolved threads', () => {
    const issue104 = JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 104,
      issueComments: [],
    });
    // Unrelated truncation sentence under `## Not covered` must NOT satisfy the 100-comment disclosure gate.
    const unrelatedTrunc = checkArtifacts({
      files: validFiles({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Not covered\n\n- Harness log output beyond the 2000-line truncation was not re-read.\n\n## Methodology\n\n**Boundary.** Container.\n`,
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: issue104,
    });
    expect(unrelatedTrunc.errors.length).toBeGreaterThan(0);
    expect(unrelatedTrunc.errors.join('\n')).toMatch(/notCovered/);

    // A nested `### Review threads` subheading is still parsed, but prose alone
    // no longer satisfies the gate (R2-4, round 5).
    const nestedDisclosure = checkArtifacts({
      files: validFiles({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Not covered\n\n### Review threads\n\nOnly the latest 100 top-level comments were snapshotted (104 total).\n\n## Methodology\n\n**Boundary.** Container.\n`,
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: issue104,
    });
    expect(nestedDisclosure.errors.join('\n')).toMatch(/notCovered/);

    // R3-4: dates (`20251129`), build numbers (`12345678`), and hex-alphabet
    // words (`defaced`) must NOT satisfy the resolved-thread resolving-commit OID guard.
    const resolvedUrl =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r300001';
    const resolvedRev = JSON.stringify({
      threads: [
        {
          path: 'src/codec.ts',
          line: 12,
          resolved: true,
          commentCount: 1,
          comments: [
            {
              url: resolvedUrl,
              author: 'maintainer-b',
              association: 'MEMBER',
              body: '**[P1]** `codec.ts` drops notes.',
            },
          ],
        },
      ],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 0,
      issueComments: [],
    });
    for (const badReason of [
      'resolved on 20251129 and verified',
      'checked on 2025-11-29 build 12345678',
      'the defaced logic was replaced',
    ]) {
      const r = checkArtifacts({
        files: validFiles({
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            reviewCoverage: [
              {
                url: resolvedUrl,
                status: 'no-defect-claimed',
                reason: badReason,
              },
            ],
          }),
        }),
        evidence: ['01-ab.png'],
        reviewThreadsText: resolvedRev,
      });
      expect(r.errors.length, badReason).toBeGreaterThan(0);
      expect(r.errors.join('\n'), badReason).toMatch(/resolving-commit OID/);
    }
    const full40Hex = checkArtifacts({
      files: validFiles({
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          transform: 'none',
          reviewCoverage: [
            {
              url: resolvedUrl,
              status: 'no-defect-claimed',
              reason: `fixed at ${HEAD}`,
            },
          ],
        }),
      }),
      evidence: ['01-ab.png'],
      reviewThreadsText: resolvedRev,
    });
    expect(full40Hex.errors).toEqual([]);
  });

  it('R3-6: pins verifiedHead wiring through checkArtifacts for two-column `At <oid>` disposition tables', () => {
    const parentOid = '1'.repeat(40);
    const shortParent = parentOid.slice(0, 7);
    const shortHead = HEAD.slice(0, 7);
    const url =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7299999001';
    const makeTableReview = (headStatus) =>
      JSON.stringify({
        threads: [],
        changeRequests: [],
        reviewCount: 0,
        reviewBodies: [],
        issueCommentCount: 1,
        issueComments: [
          {
            author: 'maintainer-a',
            association: 'MEMBER',
            url,
            body: `| ID | Severity | At \`${shortParent}\` | At \`${shortHead}\` | Finding |\n| --- | --- | --- | --- | --- |\n| R1-1 | P1 | open | ${headStatus} | \`codec.ts\` drops notes |`,
          },
        ],
      });

    // When expectedHead matches the `fixed` column, no blocking finding remains.
    const fixedAtHead = checkArtifacts({
      files: validFiles(),
      evidence: ['01-ab.png'],
      expectedHead: HEAD,
      reviewThreadsText: makeTableReview('fixed'),
    });
    expect(fixedAtHead.errors).toEqual([]);

    // When expectedHead matches a `reopened` column, merge-ready is refused.
    const reopenedAtHead = checkArtifacts({
      files: validFiles(),
      evidence: ['01-ab.png'],
      expectedHead: HEAD,
      reviewThreadsText: makeTableReview('reopened'),
    });
    expect(reopenedAtHead.errors.length).toBeGreaterThan(0);
    expect(reopenedAtHead.errors.join('\n')).toMatch(
      /merge-ready omits open blocking/,
    );
  });
});
describe('review 6107622626 (R1-1/R1-4/R1-5/R2-4/R4-1/R3-10/R4-6) witnesses', () => {
  const HEAD_OID = 'a'.repeat(40);
  const fold = (en, zh) =>
    en +
    '\n\n<details>\n<summary>中文说明</summary>\n\n' +
    zh +
    '\n\n</details>';
  const A = 'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-111';
  const B = 'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-222';
  const emptyReview = (over = {}) =>
    JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 0,
      issueComments: [],
      ...over,
    });
  const passingFiles = (over = {}) => ({
    report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
    verdict: 'merge-ready\n',
    assertions: JSON.stringify({
      pass: 4,
      fail: 0,
      total: 4,
      transform: 'none',
    }),
    boundary: JSON.stringify({ mode: 'container', detail: 'docker uid=1000' }),
    boundaryGate: JSON.stringify({ gate: 'ci-lane', passed: true }),
    ...over,
  });

  it('R1-1: task-list, italic and inline-HTML severities are recognised', () => {
    for (const body of [
      '- [ ] **P1** session leak',
      '- [ ] P1: leak',
      '- [x] **P1** session leak',
      '*P1*: leak',
      '_P1_: leak',
      '<b>P1</b>: leak',
      '<strong>P1</strong>: leak',
      '<em>P1</em>: leak',
    ]) {
      expect(extractBlockingFindings(body).length, body).toBe(1);
    }
    expect(extractBlockingFindings('P1. rdump drops FIFOs').length).toBe(1);
  });

  it('R1-1: an unterminated inline <!-- stops at the paragraph boundary', () => {
    expect(
      extractBlockingFindings(
        'Note <!-- unfinished\n\n**[P1] Real blocker.**\n\nLater --> tail',
      ).length,
    ).toBe(1);
    expect(
      extractBlockingFindings(
        '<!-- hidden\n**[P1] inside a real comment**\n-->\n\nAll good.',
      ).length,
    ).toBe(0);
  });

  it('R1-1: a pure count-breakdown row is not a blocking finding', () => {
    expect(
      extractBlockingFindings(
        '| Severity | Open | Fixed |\n| --- | --- | --- |\n| P1 | 0 | 2 |',
      ).length,
    ).toBe(0);
    expect(
      extractBlockingFindings('| Severity | Count |\n| --- | --- |\n| P1 | 3 |')
        .length,
    ).toBe(1);
  });

  it('R1-1: an escaped backtick keeps the table cells split', () => {
    const row = '| Lexer drops a \\` char | [P1] | Fixed |';
    expect(
      extractBlockingFindings(
        '## Previous findings\n\n| Finding | Severity | Disposition |\n| --- | --- | --- |\n' +
          row,
      ).map((f) => f.excerpt),
    ).toEqual([]);
  });

  it('R1-1: a negated mid-sentence [P1] is prose, an unnegated one is a tag', () => {
    const negated = extractBlockingReviewItems(
      JSON.parse(
        emptyReview({
          reviewCount: 1,
          reviewBodies: [
            {
              author: 'm',
              association: 'MEMBER',
              state: 'APPROVED',
              url: A,
              body: 'Approved — no [P1] issues remaining, nice work.',
            },
          ],
        }),
      ),
    );
    expect(negated.items.length).toBe(0);
    expect(
      hasBlockingSeverityTag('```code``` followed by [P1] on same line'),
    ).toBe(true);
  });

  it('R1-5: a bare comma ends a finite fix lead-in but not an adjective enumeration', () => {
    const threeEn = [
      '- **[P1]** R1-8 was fixed, `import.ts` `importOrders` still duplicates orders.',
      '- **[P1]** `export.ts` `exportNotes` drops notes.',
      '- **[P1]** `sync.ts` `syncCursor` loses cursor.',
    ].join('\n');
    const twoZh = [
      '- **[P1]** `import.ts` `importOrders` 重试重复下单。',
      '- **[P1]** `export.ts` `exportNotes` 导出丢备注。',
    ].join('\n');
    expect(extractBlockingFindings(fold(threeEn, twoZh)).length).toBe(3);
    for (const zh of [
      '**[P1]** R1-2: `orders.ts` 导出时丢地址。',
      '**[P1]** R1-2: Closed, cancelled, and expired orders in `orders.ts` 导出丢地址。',
    ]) {
      expect(
        extractBlockingFindings(
          fold(
            '**[P1]** R1-1: Closed, cancelled, and expired orders in `orders.ts` double-charge.',
            zh,
          ),
        ).length,
      ).toBe(2);
    }
  });

  it('R1-5: a mirrored fold dropping the Finding ID column does not conflict on the ordinal', () => {
    const main =
      '| # | Finding ID | Severity | Finding |\n| --- | --- | --- | --- |\n| 1 | R1-1 | P1 | `export.ts` `exportNotes` drops notes |\n| 2 | R1-2 | P1 | `import.ts` `importOrders` retries |';
    const ordinalOnly =
      '| # | 严重度 | 发现 |\n| --- | --- | --- |\n| 1 | P1 | `export.ts` `exportNotes` 导出丢备注 |\n| 2 | P1 | `import.ts` `importOrders` 重试重复下单 |';
    expect(extractBlockingFindings(fold(main, ordinalOnly)).length).toBe(2);
    const differentIds =
      '| # | Finding ID | Severity | Finding |\n| --- | --- | --- | --- |\n| 1 | R1-9 | P1 | `export.ts` drops notes |\n| 2 | R1-8 | P1 | `import.ts` retries |';
    expect(extractBlockingFindings(fold(main, differentIds)).length).toBe(4);
  });

  it('R4-1: a DISMISSED maintainer review body is context only', () => {
    const mk = (state) =>
      extractBlockingReviewItems(
        JSON.parse(
          emptyReview({
            reviewCount: 1,
            reviewBodies: [
              {
                author: 'm',
                association: 'MEMBER',
                state,
                url: A,
                body: '**[P1]** symlink target not validated',
              },
            ],
          }),
        ),
      );
    expect(mk('DISMISSED').items.length).toBe(0);
    expect(mk('CHANGES_REQUESTED').items.length).toBe(1);
  });

  it('R1-4: a findings phrase bound by `of` belongs to the anchor it introduces', () => {
    for (const body of [
      `See [A](${A}) and findings 1 and 2 of [B](${B})`,
      `See [A](${A}), and findings 1 and 2 of [B](${B})`,
    ]) {
      expect(reportMentionsReviewFinding(body, A, 2, 2)).toBe(false);
      expect(reportMentionsReviewFinding(body, B, 2, 2)).toBe(true);
    }
  });

  it('R1-4: a deeper heading announcing its own findings closes the section', () => {
    const nested = `### Finding 1 of 2 — ${A}\n#### Finding 2 of 2 — a separate reviewer comment\n${B}\n`;
    expect(reportMentionsReviewFinding(nested, A, 2, 2)).toBe(false);
    expect(reportMentionsReviewFinding(nested, A, 1, 2)).toBe(true);
    const evidence = `### Findings 1 and 2 — ${A}\n#### Evidence\nboth reproduced\n`;
    expect(reportMentionsReviewFinding(evidence, A, 2, 2)).toBe(true);
  });

  it('R1-4: spaced CJK 第 2、3 项 attaches forward like the tight form', () => {
    for (const cjk of [
      `[A](${A}) 第 1 项已复现，第 2、3 项，见 [B](${B})`,
      `[A](${A}) 第1项已复现，第2、3项，见 [B](${B})`,
    ]) {
      expect(reportMentionsReviewFinding(cjk, A, 2, 3)).toBe(false);
      expect(reportMentionsReviewFinding(cjk, B, 2, 3)).toBe(true);
    }
  });

  it('R2-4: the disclosure must state the truncation, not just a subject and 100', () => {
    const rev = emptyReview({ issueCommentCount: 104 });
    const withNotCovered = (nc) =>
      checkArtifacts({
        files: passingFiles({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Not covered\n\n${nc}\n\n## Methodology\n\n**Boundary.** Container.\n`,
        }),
        evidence: ['01-ab.png'],
        publishLane: true,
        reviewThreadsText: rev,
      });
    expect(
      withNotCovered(
        '- The 100-line fixture and the reviewer comments it carried were re-verified by hand.',
      ).errors.join('\n'),
    ).toMatch(/notCovered/);
    // R2-4 (round 5): prose alone no longer satisfies the gate; the structured
    // notCovered entry is authoritative.
    expect(
      withNotCovered(
        'Only the latest 100 top-level comments were snapshotted (104 total).',
      ).errors.join('\n'),
    ).toMatch(/notCovered/);
    expect(
      checkArtifacts({
        files: passingFiles({
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
            notCovered: [
              {
                kind: 'issueComments',
                detail: '104 comments; latest 100 only',
              },
            ],
          }),
        }),
        evidence: ['01-ab.png'],
        publishLane: true,
        hasHostContext: true,
        expectedReviewSha256: createHash('sha256').update(rev).digest('hex'),
        fidelityTriggerPaths: [],
        reviewThreadsText: rev,
      }).errors,
    ).toEqual([]);
  });

  it('R4-6: a bold 未覆盖 header is recognised like the ATX form', () => {
    const rev = emptyReview({ issueCommentCount: 104 });
    const runWithHeader = (headerBlock) =>
      checkArtifacts({
        files: passingFiles({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n${headerBlock}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
            notCovered: [
              { kind: 'issueComments', detail: '104 comments; latest 100' },
            ],
          }),
        }),
        evidence: ['01-ab.png'],
        publishLane: true,
        hasHostContext: true,
        expectedReviewSha256: createHash('sha256').update(rev).digest('hex'),
        fidelityTriggerPaths: [],
        reviewThreadsText: rev,
      });
    for (const header of ['## 未覆盖', '**未覆盖**', '**Not covered**']) {
      const res = runWithHeader(
        `${header}\n\nOnly the latest 100 top-level comments were snapshotted (104 total).`,
      );
      expect(res.errors, header).toEqual([]);
      expect(res.warnings.join('\n'), header).not.toMatch(
        /does not name the issueComments window/,
      );
    }
    // Negative control: without a recognised Not covered / 未覆盖 header, the
    // advisory prose-disclosure warning fires so header recognition is pinned.
    const missingHeader = runWithHeader(
      'Only the latest 100 top-level comments were snapshotted (104 total).',
    );
    expect(missingHeader.errors).toEqual([]);
    expect(missingHeader.warnings.join('\n')).toMatch(
      /does not name the issueComments window/,
    );
  });

  it('R3-10: commit <8-digit date> is not a resolving commit', () => {
    const url =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r400001';
    const rev = emptyReview({
      threads: [
        {
          path: 'a.ts',
          line: 1,
          resolved: true,
          commentCount: 1,
          comments: [
            {
              url,
              author: 'm',
              association: 'MEMBER',
              body: '**[P1]** `a.ts` drops notes.',
            },
          ],
        },
      ],
    });
    const withReason = (
      reason,
      prCommitOids = ['deadbeef1234567890abcdef1234567890abcdef'],
    ) =>
      checkArtifacts({
        hasHostContext: true,
        expectedReviewSha256: createHash('sha256').update(rev).digest('hex'),
        fidelityTriggerPaths: [],
        prCommitOids,
        files: passingFiles({
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
            reviewCoverage: [{ url, status: 'no-defect-claimed', reason }],
          }),
        }),
        evidence: ['01-ab.png'],
        publishLane: true,
        reviewThreadsText: rev,
      });
    for (const reason of [
      'resolved in commit 20251129',
      'resolved in commit 12345678',
    ]) {
      expect(withReason(reason).errors.join('\n'), reason).toMatch(
        /resolving-commit OID/,
      );
    }
    expect(withReason('resolved in commit deadbeef1').errors).toEqual([]);
    // R8-2: with hasHostContext=true and no prCommitOids, any unrelated hex
    // string must fail closed.
    expect(
      withReason('still reproduces; commit 1a2b3c4d', null).errors.join('\n'),
    ).toMatch(/carries no PR commits list/);
  });
});

describe('review 6111651489 (round 5) witnesses', () => {
  const HEAD_OID = 'a'.repeat(40);
  const A =
    'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7240861153';
  const B =
    'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-7241663536';
  const fold = (en, zh) =>
    en +
    '\n\n<details>\n<summary>中文说明</summary>\n\n' +
    zh +
    '\n\n</details>';
  const files = (over = {}) => ({
    report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
    verdict: 'merge-ready\n',
    assertions: JSON.stringify({
      pass: 4,
      fail: 0,
      total: 4,
      transform: 'none',
    }),
    boundary: JSON.stringify({ mode: 'container', detail: 'docker uid=1000' }),
    boundaryGate: JSON.stringify({ gate: 'ci-lane', passed: true }),
    ...over,
  });
  const rev = (o = {}) =>
    JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 0,
      issueComments: [],
      ...o,
    });
  const REV104 = rev({ issueCommentCount: 104 });
  const CTX = {
    hasHostContext: true,
    expectedReviewSha256: createHash('sha256').update(REV104).digest('hex'),
    fidelityTriggerPaths: [],
    reviewThreadsText: REV104,
  };

  it('R1-1: emphasis-wrapped decoration, P0/P1, open-count rows, list fences and per-tag counting', () => {
    expect(
      extractBlockingFindings('1. **🔴 Critical** export drops notes on retry')
        .length,
    ).toBe(1);
    expect(extractBlockingFindings('P0/P1: data loss on resume').length).toBe(
      1,
    );
    expect(
      extractBlockingFindings(
        '| Severity | Open | Fixed |\n| --- | --- | --- |\n| P1 | 1 | 0 |',
      ).length,
    ).toBe(1);
    expect(
      extractBlockingFindings(
        '| Severity | Open | Fixed |\n| --- | --- | --- |\n| P1 | 0 | 2 |',
      ).length,
    ).toBe(0);
    expect(
      extractBlockingFindings('- ```\n- P0: the guard is missing.').length,
    ).toBe(1);
    expect(extractBlockingFindings('- [P1] A. [P1] B.').length).toBe(2);
    // pinned negatives stay green
    expect(extractBlockingFindings('### Critical (0)').length).toBe(0);
    expect(extractBlockingFindings('**Blockers**: None').length).toBe(0);
    expect(extractBlockingFindings('| Critical | 0 |').length).toBe(0);
    expect(extractBlockingFindings('- P2 minor nit').length).toBe(0);
  });

  it('R1-4: prose-bound phrases, negated citations, bulleted pastes and nested per-finding sections', () => {
    const affirmativeBound = `${A} confirms finding 1, while this section restates findings 1 and 2 of the comment at ${B}.`;
    expect(reportMentionsReviewFinding(affirmativeBound, A, 2, 2)).toBe(false);
    expect(reportMentionsReviewFinding(affirmativeBound, B, 2, 2)).toBe(true);
    // R7 R1-4: a negated citation (`does not restate findings 1 and 2 of B`)
    // must NOT satisfy either A or B.
    const negatedBound = `${A} does not restate findings 1 and 2 of the comment at ${B}.`;
    expect(reportMentionsReviewFinding(negatedBound, A, 2, 2)).toBe(false);
    expect(reportMentionsReviewFinding(negatedBound, B, 2, 2)).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `- report.md does not reference verified blocking issue-comment ${A} (finding 2 of 2)`,
        A,
        2,
        2,
      ),
    ).toBe(false);
    const nested = `#### [comment A](${A})\n##### Finding 1 of 2\nok\n##### Finding 2 of 2\nok\n`;
    expect(reportMentionsReviewFinding(nested, A, 1, 2)).toBe(true);
    expect(reportMentionsReviewFinding(nested, A, 2, 2)).toBe(true);
    // a section that already claims numbers still closes at a sibling claim
    expect(
      reportMentionsReviewFinding(
        `### Finding 1 of 2 — ${A}\n#### Finding 2 of 2 — other\n${B}\n`,
        A,
        2,
        2,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `${A} findings 1 and 2. ${B} finding 1.`,
        A,
        2,
        2,
      ),
    ).toBe(true);
  });

  it('R2-4: only the structured notCovered entry discloses a window truncation', () => {
    const prose = (s) =>
      checkArtifacts({
        ...CTX,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Not covered\n\n${s}\n\n## Methodology\n\n**Boundary.** Container.\n`,
        }),
        evidence: ['01.png'],
        publishLane: true,
      });
    expect(
      prose(
        '- Harness log output beyond the 2000-line truncation was not re-read; the 100 comment IDs it printed were verified.',
      ).errors.join('\n'),
    ).toMatch(/notCovered/);
    expect(
      prose(
        'Only the latest 100 top-level comments were snapshotted (104 total).',
      ).errors.join('\n'),
    ).toMatch(/notCovered/);
    expect(
      checkArtifacts({
        ...CTX,
        files: files({
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
            notCovered: [
              {
                kind: 'issueComments',
                detail: '104 comments; latest 100 only',
              },
            ],
          }),
        }),
        evidence: ['01.png'],
        publishLane: true,
      }).errors,
    ).toEqual([]);
  });

  it('R1-5: an equal-count fold never absorbs a token-less prose blocker', () => {
    expect(
      extractBlockingFindings(
        fold(
          '- **[P1]** retries in `payments.ts` `chargeOrder` double-charge the customer.\n- **[P1]** retries in `orders.ts` `emitReceipt` lose the receipt.',
          '- **[P1]** `orders.ts` `emitReceipt` 重试丢收据。\n- **[P1]** 重试导入会重复创建订单。',
        ),
      ).length,
    ).toBe(3);
  });

  it('R5-5: a non-string snapshot body fails closed with an error instead of throwing or silently dropping', () => {
    const res = extractBlockingReviewItems({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 1,
      issueComments: [{ url: A, association: 'MEMBER', body: 42 }],
    });
    expect(res.errors.join('\n')).toMatch(/missing required body string/);
    expect(res.items).toEqual([]);
  });

  it('R5-6: a contraction negation is recognised like the spelled-out form', () => {
    for (const body of [
      "Approved — there isn't any [P1] issue remaining, nice work.",
      'Approved — there is no [P1] issue remaining, nice work.',
      'Approved — there are not any [P1] issues remaining.',
    ]) {
      expect(extractBlockingFindings(body).length, body).toBe(0);
    }
    expect(
      extractBlockingFindings('**[P1]** no cache invalidation').length,
    ).toBe(1);
  });

  it('R7: count summaries keep unresolved dispositions and require a real zero', () => {
    const cases = [
      [
        'fixed-single',
        '## Blocking issues\n| Severity | Fixed |\n| --- | --- |\n| P1 | 0 |',
        1,
      ],
      [
        'resolved-single',
        '## Blocking issues\n| Severity | Resolved |\n| --- | --- |\n| P1 | 0 |',
        1,
      ],
      [
        'verified-single',
        '## Blocking issues\n| Severity | Verified |\n| --- | --- |\n| P1 | 0 |',
        1,
      ],
      [
        'decorated-open-zero',
        '## Blocking issues\n| Severity | Fixed | **Open** |\n| --- | --- | --- |\n| P1 | 1 | 0 |',
        0,
      ],
      [
        'decorated-open-nonzero',
        '## Blocking issues\n| Severity | Fixed | **Open** |\n| --- | --- | --- |\n| P1 | 0 | 1 |',
        1,
      ],
      ['bare-count-zero', '| P1 | 0 |', 0],
      ['bare-count-one', '| P1 | 1 |', 1],
      ['bare-count-many', '| P1 | 3 |', 1],
    ];
    for (const [name, body, expected] of cases) {
      expect(extractBlockingFindings(body), name).toHaveLength(expected);
    }
  });

  it('R7: zero declarations do not dispose of a following real blocker list', () => {
    expect(
      extractBlockingFindings('## Blockers\nNone at this time.'),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings(
        '## Blockers\nNone at this time.\n\n1. drops rows\n2. breaks links',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings('## Blockers\nNone at this time.\n\n'),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings(
        '## Blockers\nNone at this time.\n\n## Notes\nOnly general notes, no finding.',
      ),
    ).toHaveLength(0);
  });

  it('R6: extraction keeps count rows distinct from defect descriptions', () => {
    expect(
      extractBlockingFindings(
        '## Blocking issues\n\n- auth bypass\n- crash on startup',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings('## 阻塞项\n\n1. drops bytes\n2. breaks links'),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings('| `R1 | P1 | crash in parser |'),
    ).toHaveLength(1);
    expect(extractBlockingFindings('**严重性：** P1')).toHaveLength(1);
    expect(extractBlockingFindings('严重性 P1')).toHaveLength(1);
    expect(
      extractBlockingReviewItems({
        threads: [
          {
            resolved: false,
            comments: [
              {
                author: 'maintainer',
                association: 'MEMBER',
                url: '',
                body: 'Looks good to me.',
              },
            ],
          },
        ],
        changeRequests: [],
        reviewBodies: [
          {
            author: 'maintainer',
            association: 'MEMBER',
            state: 'COMMENTED',
            url: '',
            body: 'General note without blockers.',
          },
        ],
        issueComments: [
          {
            author: 'maintainer',
            association: 'MEMBER',
            url: '',
            body: 'Thanks for the update.',
          },
        ],
      }),
    ).toMatchObject({ errors: [], items: [] });
    expect(
      extractBlockingFindings('## Blockers\nNone at this time.'),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings(
        '## Blocking issues\n\n| Severity | Count |\n| --- | --- |\n| P1 | 0 |',
      ),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings(
        '## Blocking issues\n\n| Severity | Count |\n| --- | --- |\n| P1 | 1 |',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '| R1-2 | parser drops records |\n| --- | --- |\n| P1 | 0 |',
      ),
    ).toHaveLength(1);
    const body =
      '**[P1]** R3-2: was fixed only for admins; guests still leak rows in `export.ts`.\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R3-3: 访客在 `export.ts` 仍丢行。\n</details>';
    expect(extractBlockingFindings(body)).toHaveLength(2);
  });

  it('R6: citation ownership respects Chinese binders and quote exits', () => {
    const a =
      'https://github.com/QwenLM/qwen-code/pull/1#issuecomment-123456789';
    const b =
      'https://github.com/QwenLM/qwen-code/pull/1#issuecomment-987654321';
    expect(
      reportMentionsReviewFinding(
        `See [A](${a}) and 问题 1、2 见 [B](${b})`,
        a,
        2,
        2,
        { knownUrls: [a, b] },
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `See [A](${a}) and 问题 1、2 见 [B](${b})`,
        b,
        2,
        2,
        { knownUrls: [a, b] },
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `See [A](${a}) finding 1 of 2; 问题 1、2 见 [B](${b})`,
        a,
        1,
        2,
        { knownUrls: [a, b] },
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `> [A](${a})\n>\nB (${b}) finding 2 of 2`,
        a,
        2,
        2,
        { knownUrls: [a, b] },
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `> [A](${a})\n>\nB (${b}) finding 2 of 2`,
        b,
        2,
        2,
        { knownUrls: [a, b] },
      ),
    ).toBe(true);
  });

  it('R6: only real bot authors may use automatic-report exemptions', () => {
    const marker =
      '<!-- qwen-triage:verify-state=running -->\nFinding [P1] auth mismatch remains.';
    for (const author of ['releasebot', 'reviewer-bot']) {
      expect(
        extractBlockingReviewItems({
          threads: [],
          changeRequests: [],
          reviewBodies: [],
          issueComments: [
            {
              url: 'https://github.com/QwenLM/qwen-code/pull/1#issuecomment-123456789',
              author,
              association: 'MEMBER',
              body: marker,
            },
          ],
        }).items,
      ).toHaveLength(1);
    }
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            url: 'https://github.com/QwenLM/qwen-code/pull/1#issuecomment-123456789',
            author: 'reviewer',
            association: 'MEMBER',
            body: marker,
          },
        ],
      }).items,
    ).toHaveLength(1);
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            url: 'https://github.com/QwenLM/qwen-code/pull/1#issuecomment-123456789',
            author: 'github-actions[bot]',
            association: 'MEMBER',
            body: marker,
          },
        ],
      }).items,
    ).toHaveLength(0);
  });

  it('R5-12: merge-ready without a host context is refused', () => {
    const res = checkArtifacts({
      files: files(),
      evidence: ['01.png'],
      publishLane: true,
    });
    expect(res.errors.join('\n')).toMatch(
      /publish lane requires a host --context snapshot/,
    );
  });

  it('R5-10: uid=0 needs a structured root-only disclosure', () => {
    const CLEAN = {
      hasHostContext: true,
      expectedReviewSha256: createHash('sha256').update(rev()).digest('hex'),
      fidelityTriggerPaths: [],
      reviewThreadsText: rev(),
    };
    const gate0 = JSON.stringify({ gate: 'ci-lane', passed: true, uid: 0 });
    const base = {
      ...CLEAN,
      publishLane: true,
      files: files({ boundaryGate: gate0 }),
      evidence: ['01.png'],
    };
    expect(checkArtifacts(base).errors.join('\n')).toMatch(/root-only/);
    expect(
      checkArtifacts({
        ...base,
        files: files({
          boundaryGate: gate0,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            notCovered: [
              {
                kind: 'root-only',
                axis: 'made-up-axis',
                detail: 'unknown axis must be refused',
              },
            ],
          }),
        }),
      }).errors.join('\n'),
    ).toMatch(/root-only/);
    expect(
      checkArtifacts({
        ...base,
        files: files({
          boundaryGate: gate0,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            notCovered: [
              {
                kind: 'root-only',
                axis: 'sparse-layout',
                detail: 'sparse-layout cannot be waived by root-only',
              },
            ],
          }),
        }),
      }).errors.join('\n'),
    ).toMatch(/root-only/);
    expect(
      checkArtifacts({
        ...base,
        files: files({
          boundaryGate: gate0,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
            notCovered: [
              {
                kind: 'root-only',
                axis: 'metadata',
                detail: 'unprivileged ownership paths not exercised',
              },
            ],
          }),
        }),
      }).errors,
    ).toEqual([]);
  });

  it('R7: review-bound host context requires classification outside --publish-lane', () => {
    const revDir = mkdtempSync(join(tmpdir(), 'r7-compact-context-'));
    tmpDirs.push(revDir);
    const rev = writeEmptyReviewBinding(revDir);
    const prepared = prepareArtifactWitness(makeArtifactDir(validFiles()), {
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      headRefOid: HEAD,
    });
    const runWithSnapshot = (snapshot, extraArgs = []) => {
      const text = `${JSON.stringify(snapshot)}\n`;
      const path = join(revDir, 'minimal-host.json');
      writeFileSync(path, text);
      return spawnSync(
        process.execPath,
        [
          SCRIPT,
          ...extraArgs,
          '--context',
          path,
          '--context-root',
          prepared.clone,
          '--context-sha256',
          createHash('sha256').update(text, 'utf8').digest('hex'),
          ...rev.reviewArgs,
          prepared.dir,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, QWEN_VERIFY_CONTEXT: '' },
        },
      );
    };
    const compact = {
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      baseRefOid: '0'.repeat(40),
      headRefOid: HEAD,
      reviewSha256: rev.reviewSha256,
      fidelityTriggerPaths: [],
    };
    const missing = runWithSnapshot(compact);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(
      /carries reviewSha256 without trustClassification/,
    );
    // Adding unrelated decorative fields must not bypass the gate.
    const decorated = runWithSnapshot({ ...compact, author: 'maintainer' });
    expect(decorated.status).toBe(1);
    expect(decorated.stderr).toMatch(
      /carries reviewSha256 without trustClassification/,
    );
    // CI --publish-lane writes a 4-field live review context after authorize.
    const publishCtx = {
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      headRefOid: HEAD,
      reviewSha256: rev.reviewSha256,
      fidelityTriggerPaths: [],
    };
    expect(runWithSnapshot(publishCtx, ['--publish-lane']).status).toBe(0);
    expect(
      runWithSnapshot({
        ...compact,
        trustClassification: {
          prTrust: 'local-owner',
          executionClass: 'trusted-shared-kernel',
        },
      }).status,
    ).toBe(0);
  });

  it('R5-9: an extract-repack round must declare all five fidelity axes measured', () => {
    const CLEAN = {
      hasHostContext: true,
      expectedReviewSha256: createHash('sha256').update(rev()).digest('hex'),
      fidelityTriggerPaths: [],
      reviewThreadsText: rev(),
    };
    const report = `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Methodology\n\n**Boundary.** Container. Extract-repack via debugfs rdump then repack.\n**Transform.** extract-repack.\n`;
    const oracleReport = `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Methodology\n\n**Boundary.** Container. Full differential oracle.\n**Transform.** full-differential-oracle.\n`;
    expect(
      checkArtifacts({
        ...CTX,
        files: files({
          report,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/fidelityAxes/);
    const mkProbe = (
      head = HEAD_OID,
      logicalBytes = 1000 + Math.abs(1000 - 64),
      sparseBytes = 64,
      uid = 1000,
    ) => {
      const sha = 'a'.repeat(64);
      const payload = {
        schema: FIDELITY_PROBE_SCHEMA,
        headRefOid: head.toLowerCase(),
        uid,
        sourceRealpath: '/tmp/fidelity-src',
        targetRealpath: '/tmp/fidelity-dst',
        axes: {
          'file-type': {
            passed: true,
            logicalBytes,
            entriesChecked: 4,
            fifoSupported: true,
            nonRegularTypesObserved: ['fifo', 'symlink'],
            missingRequiredTypes: [],
            mismatches: 0,
            mismatchDetails: [],
          },
          'inode-topology': {
            passed: true,
            logicalBytes,
            hardlinkGroupsExpected: 1,
            hardlinkGroupsPreserved: 1,
            hardlinkGroupsUnexpected: 0,
            mismatches: 0,
            mismatchDetails: [],
          },
          metadata: {
            passed: true,
            logicalBytes,
            entriesChecked: 4,
            xattrsSupported: true,
            xattrsObservedCount: 1,
            mismatches: 0,
            mismatchDetails: [],
          },
          content: {
            passed: true,
            logicalBytes,
            filesChecked: 2,
            sha256Before: sha,
            sha256After: sha,
            mismatches: 0,
            mismatchDetails: [],
          },
          'sparse-layout': {
            passed: true,
            logicalBytes,
            allocatedBytes: sparseBytes,
            sparseFilesChecked: 1,
            mismatches: 0,
            mismatchDetails: [],
          },
        },
      };
      const manifestSha256 = createHash('sha256')
        .update(JSON.stringify(payload), 'utf8')
        .digest('hex');
      return JSON.stringify({ ...payload, manifestSha256 });
    };
    const defaultProbe = mkProbe();
    const defaultProbeSha12 = JSON.parse(defaultProbe).manifestSha256.slice(
      0,
      12,
    );
    const defaultTransformRecord = {
      sourcePath: '/tmp/fidelity-src',
      targetPath: '/tmp/fidelity-dst',
    };
    const reportWithProbe = `${report}\nProbe manifest: \`${defaultProbeSha12}\`.\n`;
    const oracleReportWithProbe = `${oracleReport}\nProbe manifest: \`${defaultProbeSha12}\`.\n`;
    const axes = [
      'file-type',
      'inode-topology',
      'metadata',
      'content',
      'sparse-layout',
    ].map((axis) => ({
      axis,
      measured: true,
      measuredAt: HEAD_OID,
      logicalBytes: 1000 + Math.abs(1000 - 64),
      ...(axis === 'sparse-layout' ? { sparse: true, sparseBytes: 64 } : {}),
    }));
    expect(
      checkArtifacts({
        ...CLEAN,
        expectedHead: HEAD_OID,
        fidelityProbeText: defaultProbe,
        publishLane: true,
        files: files({
          report: reportWithProbe,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            transformRecord: defaultTransformRecord,
            fidelityAxes: axes,
          }),
        }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);
    expect(
      checkArtifacts({
        ...CLEAN,
        expectedHead: HEAD_OID,
        fidelityProbeText: defaultProbe,
        files: files({
          report: reportWithProbe,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            transformRecord: defaultTransformRecord,
            fidelityAxes: axes.map((axis) =>
              axis.axis === 'sparse-layout' ? { ...axis, sparse: false } : axis,
            ),
          }),
        }),
      }).errors.join('\n'),
    ).toMatch(/sparse-layout/);
    // R7 R6-1: declaring `full-differential-oracle` cannot waive five-axis
    // measurements either; both transform protocols require all five axes.
    expect(
      checkArtifacts({
        ...CLEAN,
        expectedHead: HEAD_OID,
        fidelityProbeText: defaultProbe,
        publishLane: true,
        files: files({
          report: oracleReportWithProbe,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'full-differential-oracle',
            transformRecord: defaultTransformRecord,
          }),
        }),
      }).errors.join('\n'),
    ).toMatch(/fidelityAxes/);
    expect(
      checkArtifacts({
        ...CLEAN,
        expectedHead: HEAD_OID,
        fidelityProbeText: defaultProbe,
        publishLane: true,
        files: files({
          report: oracleReportWithProbe,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'full-differential-oracle',
            transformRecord: defaultTransformRecord,
            fidelityAxes: axes,
          }),
        }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);

    const withTransform = (transform, measuredAxes = axes) =>
      checkArtifacts({
        ...CLEAN,
        expectedHead: HEAD_OID,
        fidelityProbeText: defaultProbe,
        publishLane: true,
        files: files({
          report: reportWithProbe,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform,
            transformRecord: defaultTransformRecord,
            fidelityAxes: measuredAxes,
          }),
        }),
        evidence: ['01.png'],
      }).errors;
    expect(
      withTransform(
        'extract-repack',
        axes.map((axis) =>
          axis.axis === 'file-type' ? { ...axis, logicalBytes: 0 } : axis,
        ),
      ).join('\n'),
    ).toMatch(/file-type/);
    for (const normalized of [
      'Extract-Repack',
      'extract_repack',
      'extract-repack ',
    ]) {
      expect(withTransform(normalized), normalized).toEqual([]);
    }
    expect(withTransform(undefined).join('\n')).toMatch(
      /requires assertions\.json transform/,
    );
    expect(withTransform('rdump-repack').join('\n')).toMatch(
      /unknown transform/,
    );
    expect(withTransform('').join('\n')).toMatch(/non-empty string/);
    expect(withTransform(null).join('\n')).toMatch(/non-empty string/);
    expect(
      checkArtifacts({
        ...CLEAN,
        publishLane: true,
        files: files({
          report: report
            .replace(
              'Extract-repack via debugfs rdump then repack.',
              'direct source inspection.',
            )
            .replace('**Transform.** extract-repack.', '**Transform.** none.'),
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);
  });

  it('R8 (review 6128464987 & verify 7305763806): default-blocking extraction, scanner fixes, foreign anchors, fenced/thematic/negated citations, positive-only bilingual pairing, fidelity gate backstops, and CI clean-report exemptions', () => {
    // R1-1: visible P0/P1/Critical/Blocker blocks by default unless a closed
    // exemption matches; table unmatched backticks, list child fences, and
    // post-</details> quote prefixes stay intact.
    expect(
      extractBlockingFindings('(P1) `export.ts` drops notes.'),
    ).toHaveLength(1);
    expect(extractBlockingFindings('P1 `export.ts` drops notes.')).toHaveLength(
      1,
    );
    expect(
      extractBlockingFindings('- **Severity:** 🔴 P0 — data loss on resume'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '| ID | Finding | Severity |\n| --- | --- | --- |\n| R1 | foo `bar | P1 |',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '- item\n  ```\n  unclosed example\n- P1: real blocker after indented list fence',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '> <details><summary>中文说明</summary>\n> old\n> </details> (P1) trailing quoted blocker',
      ),
    ).toHaveLength(1);
    // Closed exemptions & F2 boundary stay accurate.
    expect(extractBlockingFindings('### Critical (0)')).toHaveLength(0);
    expect(extractBlockingFindings('| Critical | 0 |')).toHaveLength(0);
    expect(extractBlockingFindings('- P2 minor nit')).toHaveLength(0);
    expect(
      extractBlockingFindings('None of the [P1] items remain.'),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings('None of the fixes worked; [P1] still crashes.'),
    ).toHaveLength(1);

    // R1-4: foreign `/files#r<id>` and bare `#r<id>`, fenced blocks, thematic
    // breaks, and negated citations must not credit target finding.
    const foreignFiles =
      'https://github.com/QwenLM/qwen-code/pull/5/files#r4728391142';
    const docFiles = `Confirmed ${A} (finding 1) and the separate note ${foreignFiles} (finding 2).`;
    expect(
      reportMentionsReviewFinding(docFiles, A, 2, 2, { knownUrls: [A, B] }),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(docFiles, A, 1, 2, { knownUrls: [A, B] }),
    ).toBe(true);
    const docBareR = `Confirmed ${A} (finding 1) and the separate note #r4728391142 (finding 2).`;
    expect(
      reportMentionsReviewFinding(docBareR, A, 2, 2, { knownUrls: [A, B] }),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `\`\`\`\nVerified ${A} findings 1 and 2\n\`\`\``,
        A,
        1,
        2,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(`\`\`\`\nVerified ${A}\n\`\`\``, A, 1, 1),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified ${A} finding 1\n\n---\n\nSeparate note finding 2`,
        A,
        2,
        2,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `This summary does not restate findings 1 and 2 of ${B}.`,
        B,
        2,
        2,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `This summary does not mention ${B}.`,
        B,
        1,
        1,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified ${B} findings 1 and 2: not reproduced at HEAD.`,
        B,
        2,
        2,
      ),
    ).toBe(true);

    // R1-5: token-less fold pairs never merge by position; generic prose tokens
    // (`P0/P1`, `Node.js`, `e.g`) do not merge unrelated items; `中文摘要` fold
    // headings are recognized; checkArtifacts refuses merge-ready with 1 entry.
    const foldBody =
      '1. **[P1] Issue 18609 breaks parser.**\n<details><summary>中文说明</summary>\n1. **[P1] 问题 18609 导致数据丢失。**\n</details>';
    expect(extractBlockingFindings(foldBody)).toHaveLength(2);
    const foldSnap = JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 1,
      issueComments: [
        { url: A, author: 'maintainer', association: 'MEMBER', body: foldBody },
      ],
    });
    const oneEntryRefused = checkArtifacts({
      hasHostContext: true,
      publishLane: true,
      expectedReviewSha256: createHash('sha256').update(foldSnap).digest('hex'),
      fidelityTriggerPaths: [],
      reviewThreadsText: foldSnap,
      files: files({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\nVerified finding 1 of ${A}.\n\n## Methodology\n\n**Boundary.** container\n`,
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          reviewCoverage: [
            {
              url: A,
              finding: 1,
              status: 'not-reproduced',
              evidence: 'checked english only',
            },
          ],
        }),
      }),
      evidence: ['01.png'],
    });
    expect(oneEntryRefused.errors.join('\n')).toMatch(/finding 2 of 2/);
    expect(
      extractBlockingFindings(
        '1. **[P1]** Node.js e.g timeout breaks login.\n<details><summary>中文摘要 — 判定：findings</summary>\n1. **[P1]** Node.js e.g 导出丢失权限。\n</details>',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '1. **[P1]** R1-1: `codec.ts` drops notes.\n<details><summary>中文摘要</summary>\n1. **[P1]** R1-1: `codec.ts` 丢失备注。\n</details>',
      ),
    ).toHaveLength(1);

    // R6-1 & verify #7305763806 F1 & R7-3: merge-ready requires explicit
    // assertions.json transform + matching Methodology **Transform.** line;
    // prose claims under transform="none" emit a warning while honest denials
    // stay completely clean; non-array fidelityAxes fails closed.
    const CLEAN = {
      hasHostContext: true,
      publishLane: true,
      expectedReviewSha256: createHash('sha256').update(rev()).digest('hex'),
      fidelityTriggerPaths: [],
      reviewThreadsText: rev(),
    };
    const e2fsReport = `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Methodology\n\n**Boundary.** Real e2fsprogs derivation (debugfs + mkfs.ext4) in container.\n**Transform.** none.\n`;
    expect(
      checkArtifacts({
        ...CLEAN,
        files: files({
          report: e2fsReport,
          assertions: JSON.stringify({ pass: 4, fail: 0, total: 4 }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/requires assertions\.json transform/);
    const incidentReport = `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Methodology\n\n**Boundary.** Container. Extract with \`debugfs rdump\`, reassemble with \`mkfs.ext4 -d\`.\n**Transform.** none.\n`;
    expect(
      checkArtifacts({
        ...CLEAN,
        files: files({
          report: incidentReport,
          assertions: JSON.stringify({ pass: 4, fail: 0, total: 4 }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/requires assertions\.json transform/);
    expect(
      checkArtifacts({
        ...CLEAN,
        files: files({
          report: incidentReport,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).warnings.join('\n'),
    ).toMatch(/declares transform="none"/);
    const honestDenialReport = `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Not covered\n\n- No extract-repack was performed on this docs-only diff.\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`;
    expect(
      checkArtifacts({
        ...CLEAN,
        files: files({ report: honestDenialReport }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);
    expect(
      checkArtifacts({
        ...CLEAN,
        files: files({
          report: honestDenialReport,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);
    expect(
      checkArtifacts({
        ...CLEAN,
        files: files({
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            fidelityAxes: 'yes',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/fidelityAxes must be an array/);

    // R7-6: clean-report exemption recognizes qwen-code-ci-bot and ✅ merge-ready,
    // while findings reports from the same bot still stay blocking.
    const cleanEmojiReport = `<!-- qwen-triage:verify -->\nPR #18609 — **Verdict: ✅ merge-ready** — 10 passed\n\nQuotes old [P1] finding for context.\n\n_— model via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_`;
    const ciBotClean = extractBlockingReviewItems({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 1,
      issueComments: [
        {
          url: A,
          author: 'qwen-code-ci-bot',
          association: 'MEMBER',
          body: cleanEmojiReport,
        },
      ],
    });
    expect(ciBotClean.errors).toEqual([]);
    expect(ciBotClean.items).toEqual([]);
    const ciBotFindings = extractBlockingReviewItems({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 1,
      issueComments: [
        {
          url: A,
          author: 'qwen-code-ci-bot',
          association: 'MEMBER',
          body: '<!-- qwen-triage:verify -->\n**Verdict: findings**\n\n- [P1] real failure.',
        },
      ],
    });
    expect(ciBotFindings.items).toHaveLength(1);
  });

  it('Pass-1 adversarial audit hardening: GFM table pipes, R1-1 exemptions, R1-4 coordinated/Setext/URL-query citations, R1-5 strict pairing, R6-1 clause/bidirectional/strict-axes fidelity, and R7-6 standing-CR/mixed-report defenses', () => {
    const A =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-111111111';
    const B =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r222222222';
    const R5 =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r555555555';
    const CLEAN = {
      hasHostContext: true,
      publishLane: true,
      expectedReviewSha256: createHash('sha256').update(rev()).digest('hex'),
      fidelityTriggerPaths: [],
      reviewThreadsText: rev(),
    };
    const CLEAN_REPORT = `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`;
    const VALID_AXES = [
      { axis: 'file-type', measured: true, logicalBytes: 128 },
      { axis: 'inode-topology', measured: true, logicalBytes: 256 },
      { axis: 'metadata', measured: true, logicalBytes: 512 },
      { axis: 'content', measured: true, logicalBytes: 1024 },
      {
        axis: 'sparse-layout',
        measured: true,
        logicalBytes: 1048576,
        sparse: true,
        sparseBytes: 4096,
      },
    ];

    // R1-1: missing-fix, zero-fixed, Chinese prefix, link-wrapped, preposition,
    // predicative blocker/critical, Critical. Path, ### P1. list, GFM §4.10 table pipes.
    for (const blocker of [
      'None of the P0 issues were fixed in this commit.',
      '0 P1 bugs resolved so far — still blocking merge.',
      'Zero Critical issues have been fixed at HEAD.',
      'No P1 fix landed in this commit — still broken.',
      'Without P1 fix, login breaks for all users.',
      '除非 P1 崩溃修复，否则禁止合入。',
      '发现 P1: 无权限校验即可删除任意会话。',
      'Found P1: 0-byte upload crashes the worker process.',
      'Found P1: None of the auth checks execute on POST.',
      '- [P1](https://example.com/rubric#high) Auth bypass in login.ts',
      '[P0](https://example.com/sev): Data corruption in export.ts',
      'Blocking on P1 race condition in cache.ts.',
      'Marking this as P1: auth bypass in login.ts.',
      'This is a blocker: missing auth check in server.ts.',
      'This race condition is critical and corrupts state.',
      'Critical. Path traversal allows reading /etc/passwd.',
      'Critical value corruption in cache.ts drops writes.',
      '| Notes | Severity | Detail |\n| --- | --- | --- |\n| stray ` tick | P1 | another ` tick in auth.ts |',
      '| Col1 | Severity | Detail |\n| --- | --- | --- |\n| `foo | P1 | bar` in auth.ts |',
    ]) {
      expect(extractBlockingFindings(blocker).length, blocker).toBeGreaterThan(
        0,
      );
    }
    expect(
      extractBlockingFindings(
        '### P1.\n- Auth bypass in login.ts\n- Data loss in export.ts',
      ),
    ).toHaveLength(2);

    // R1-1 non-blocking false-positive guards: completed-fix LGTM, URLs, p1-compat,
    // benign compound nouns, parenthesized zero summaries, <em>P1</em>: 0,
    // Previous findings fixed lists, col-0 fence after list, single-line </details>.
    for (const benign of [
      'All P1 issues are resolved, LGTM!',
      'Verified the P1 fix at HEAD, ready to merge.',
      '已修复所有 P1 问题，LGTM。',
      'Critical 漏洞已在最新提交中解决，批准合入。',
      'LGTM, see docs at https://example.com/docs/critical/setup.',
      'Enabled p1-compat flag for legacy callers, LGTM.',
      'Tests ensure critical invariants hold across restarts.',
      'Only non critical nits remain, approving.',
      'Summary: 0 open issues (P0/P1).',
      'Critical issues: none.',
      'Approved — no (**[P1]**) issues left.',
      '<em>P1</em>: 0',
      '### Previous findings\n- R1-1 (P1): fixed at abc1234',
      '- Normal bullet item\n```\nexample\n```\n    [P1] indented code block\n',
    ]) {
      expect(extractBlockingFindings(benign), benign).toHaveLength(0);
    }
    expect(
      extractBlockingFindings(
        'P1: auth.ts `authBypass` bypass\n\n<details><summary>中文说明</summary> P1: auth.ts `authBypass` 绕过 </details> P1: export.ts data loss',
      ),
    ).toHaveLength(2);

    // R1-4: Review Coverage bug descriptions allowed, negated status cells blocked,
    // coordinated Verified A and did not verify B preserved, /changes#r & ?w=1#r
    // isolated, short #r1/#r2 safe, Setext headings respected.
    expect(
      reportMentionsReviewFinding(
        `| Source | Claim | Outcome |\n| --- | --- | --- |\n| ${R5} | \`parser\` silently ignores malformed headers | Verified not-reproduced at HEAD |`,
        R5,
        1,
        1,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Verified ${R5}, though Windows CI test was skipped.`,
        R5,
        1,
        1,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `| Source | Claim | Outcome |\n| --- | --- | --- |\n| ${R5} | auth bug | Not verified |`,
        R5,
        1,
        1,
      ),
    ).toBe(false);
    const coord = `Verified ${A} and did not verify ${B}.`;
    expect(
      reportMentionsReviewFinding(coord, A, 1, 1, { knownUrls: [A, B] }),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(coord, B, 1, 1, { knownUrls: [A, B] }),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Ref ${A}. We did not verify it in this round.`,
        A,
        1,
        1,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `This report intentionally omits the following review:\n- ${A}`,
        A,
        1,
        1,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified ${A} and [finding 2](https://github.com/QwenLM/qwen-code/pull/18609/files?w=1#r222222222).`,
        A,
        2,
        2,
        { knownUrls: [A, B] },
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified ${A} (see #r2, findings 1 and 2).`,
        A,
        2,
        2,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `### ${A}\n\nVerified finding 1.\n\nFinding 2\n---\nBelongs to ${B}`,
        A,
        2,
        2,
        { knownUrls: [A, B] },
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified ${A}\n---\nFinding 2 was reproduced and fixed.`,
        A,
        2,
        2,
      ),
    ).toBe(true);

    // R1-5: Pass-2 rejects rowOrdinal/round/version/SHA, <summary> blockers preserved,
    // generic prose tokens / prerelease / #r<id> never collapse distinct items.
    for (const id of ['1', 'R1', 'v1.0', 'abc1234']) {
      expect(
        extractBlockingFindings(
          `| Finding ID | Severity | Description |\n| --- | --- | --- |\n| ${id} | P1 | Session timeout drops edits |\n\n<details>\n<summary>中文说明</summary>\n\n| 问题编号 | 严重度 | 描述 |\n| --- | --- | --- |\n| ${id} | P1 | 导出丢失附件 |\n\n</details>`,
        ),
        `id=${id}`,
      ).toHaveLength(2);
    }
    expect(
      extractBlockingFindings(
        '<details>\n<summary>Chinese — [P1] data corruption in export.ts</summary>\nDetails.\n</details>',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '- [P1] Session timeout breaks `fail-closed` handling\n\n<details>\n<summary>中文说明</summary>\n\n- [P1] 导出附件在 `fail-closed` 模式下丢失\n\n</details>',
      ),
    ).toHaveLength(2);

    // R6-1 & R7-3: clause-level denial prevents same-line splicing bypass
    // (advisory warning under transform="none"), honest denials emit neither
    // error nor warning, and duplicate/unknown/non-object/empty fidelityAxes,
    // mixed root-only, ci-lane uid:"0", and non-array notCovered are refused.
    for (const bypassReport of [
      `${CLEAN_REPORT}\n\nNo rdump fallback; ran extract-repack via debugfs + mkfs.ext4 -d.\n`,
      `${CLEAN_REPORT}\n\nBuilt image with mkfs.ext4 -d after extracting with debugfs.\n`,
      `${CLEAN_REPORT}\n\nRan mke2fs -t ext4 -d /tmp/rootfs out.ext4.\n`,
      `${CLEAN_REPORT}\n\nFiles were extracted and repacked into the target rootfs.\n`,
    ]) {
      expect(
        checkArtifacts({
          ...CLEAN,
          files: files({ report: bypassReport }),
          evidence: ['01.png'],
        }).warnings.join('\n'),
        bypassReport,
      ).toMatch(/declares transform="none"/);
    }
    for (const honestReport of [
      `${CLEAN_REPORT}\n\n| Step | Used |\n| --- | --- |\n| extract-repack | N/A |\n`,
      `${CLEAN_REPORT}\n\nDid not run debugfs or mkfs.ext4.\n`,
      `${CLEAN_REPORT}\n\nUpdated the \`extract-repack\` documentation wording only.\n`,
    ]) {
      const honestRes = checkArtifacts({
        ...CLEAN,
        files: files({ report: honestReport }),
        evidence: ['01.png'],
      });
      expect(honestRes.errors, honestReport).toEqual([]);
      expect(honestRes.warnings.join('\n'), honestReport).not.toMatch(
        /declares transform="none"/,
      );
    }
    expect(
      checkArtifacts({
        ...CLEAN,
        files: files({
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            fidelityAxes: [
              {
                axis: 'sparse-layout',
                measured: false,
                logicalBytes: 0,
                sparse: false,
              },
              ...VALID_AXES,
            ],
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/duplicate axis/);
    expect(
      checkArtifacts({
        ...CLEAN,
        files: files({
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            notCovered: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/notCovered must be an array/);
    expect(
      checkArtifacts({
        ...CLEAN,
        files: files({
          boundaryGate: JSON.stringify({
            gate: 'require-isolation',
            passed: true,
            observed: ['/.dockerenv'],
            credentialFree: true,
            signals: ['no-gh-token'],
            uid: 0,
          }),
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            notCovered: [
              {
                kind: 'root-only',
                axis: 'metadata',
                detail: 'root skips chown',
              },
              {
                kind: 'root-only',
                axis: 'sparse-layout',
                detail: 'invalid sibling',
              },
            ],
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/root-only entry for axis "sparse-layout" is invalid/);
    expect(
      checkArtifacts({
        ...CLEAN,
        publishLane: true,
        files: files({
          boundaryGate: JSON.stringify({
            gate: 'ci-lane',
            passed: true,
            uid: '0',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/uid must be a non-negative integer/);

    // R7-6: standing CHANGES_REQUESTED never exempted; mixed merge-ready + [P0]
    // and emoji/past-2000 findings refused; bold **Verdict:** ✅ merge-ready exempted.
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [
          {
            author: 'maint',
            association: 'MEMBER',
            url: 'https://github.com/QwenLM/qwen-code/pull/18609#pullrequestreview-999',
            body: '> Verdict: ✅ merge-ready\n\nDisagreed — [P0] Auth bypass still reproduces!\n\n_— qwen via Qwen Code /verify-pr (v0.29.0; skill 0123456789ab)_',
          },
          {
            author: 'maint',
            association: 'MEMBER',
            url: 'https://github.com/QwenLM/qwen-code/pull/18609#pullrequestreview-1000',
            body: 'Verdict: ✅ merge-ready\n\nChecked [P1] earlier.\n\n_— qwen via Qwen Code /verify-pr (v0.29.0; skill 0123456789ab)_',
          },
        ],
        reviewBodies: [],
        issueComments: [],
      }).items,
    ).toHaveLength(2);
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            author: 'maint',
            association: 'MEMBER',
            url: A,
            body: 'Verdict: ✅ merge-ready\n\n- [P0] Auth bypass in login.ts still reproduces!\n\n_— qwen via Qwen Code /verify-pr (v0.29.0; skill 0123456789ab)_',
          },
          {
            author: 'qwen-code-ci-bot',
            association: 'MEMBER',
            url: B,
            body: `<!-- qwen-triage:verify -->\n**Sandboxed verification: ✅ passed**\n\n${'x'.repeat(2100)}\n\nVerdict: ❌ findings\n\n- [P1] Real bug.\n\n— _Qwen Code · sandboxed verification_`,
          },
        ],
      }).items,
    ).toHaveLength(2);
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            author: 'maint',
            association: 'MEMBER',
            url: A,
            body: '**Verdict:** ✅ merge-ready\n\nVerified previous P1 issue in auth.ts is fixed.\n\n_— qwen via Qwen Code /verify-pr (v0.29.0; skill 0123456789ab)_',
          },
        ],
      }).items,
    ).toEqual([]);
  });

  it('Pass-2 adversarial audit hardening: URL punctuation boundary, shared active-defect cues, copula-less LGTM, scoped caveats, predicate/parenthesized anchor slicing, clean-report tables/fences, and header-aware/context-aware fidelity detection', () => {
    const A =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-111111111';
    const B =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r222222222';
    const C =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r333333333';
    const CLEAN = {
      hasHostContext: true,
      publishLane: true,
      expectedReviewSha256: createHash('sha256').update(rev()).digest('hex'),
      fidelityTriggerPaths: [],
      reviewThreadsText: rev(),
    };
    const CLEAN_REPORT = `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_OID}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`;

    // Pass-2 A-C1: URL followed immediately by ASCII/CJK punctuation + [P1]/[P0]
    for (const urlTag of [
      'see https://github.com/o/r/pull/1#issuecomment-111111,[P1] auth bypass',
      'see https://github.com/o/r/pull/1/files#r123456.[P1] auth bypass',
      '参考 https://github.com/o/r/pull/1，[P0] 认证绕过',
      '详见 https://x.test/docs。[P1] 认证绕过',
      'see https://x.test/a;[P1] auth bypass',
    ]) {
      expect(extractBlockingFindings(urlTag).length, urlTag).toBeGreaterThan(0);
    }

    // Pass-2 A-C2 & A-m1/m2/m3: Previous findings active defects, plural defects/P0s/P1s, org-noun defect attacks
    for (const active of [
      '## Previous findings\n- [P0] R1-1: auth bypass fixed in comment, real exploit remains',
      '## Previous findings\n- [P0] R1-1: the guard was fixed but the hole persists',
      '## Previous findings\n- [P1] R1-2: overflow resolved on paper, binary unpatched',
      '## Previous findings\n- [P1] R1-3: race addressed in docs, exploit outstanding',
      'None of the P0s were fixed in this commit.',
      '0 P1s fixed so far — still blocking merge.',
      '2 P1s remain open.',
      'This PR introduces critical section races.',
      'P1 queue starvation blocks worker shutdown.',
    ]) {
      expect(extractBlockingFindings(active).length, active).toBeGreaterThan(0);
    }

    // Pass-2 A-M3 & A-m5: copula-less LGTM shorthands & parenthesized completed-fix fold summary
    for (const benign of [
      'All P0/P1 fixed, LGTM!',
      'P1 fixed',
      'All Critical resolved',
      'All P1 blockers resolved',
      'P1 issues resolved',
      '0 open P1s.',
    ]) {
      expect(extractBlockingFindings(benign), benign).toHaveLength(0);
    }
    expect(
      extractBlockingFindings(
        '**[P1]** R1-1: `codec.ts` drops notes.\n\n<details>\n<summary>中文说明（P0/P1 已修复）</summary>\n\n**[P1]** R1-1: `codec.ts` 丢失备注。\n\n</details>',
      ),
    ).toHaveLength(1);

    // Pass-2 A-M2, M5, M6, M7, M8: scoped caveats, leading-label negation,
    // intervening/parenthesized predicates, and bare-following list intros.
    for (const validCaveat of [
      `Verified ${A}. We did not test it on Windows.`,
      `Verified ${A} (fixed). CI did not cover it in legacy mode.`,
      `Verified ${A}. We did not check it under root.`,
    ]) {
      expect(
        reportMentionsReviewFinding(validCaveat, A, 1, 1),
        validCaveat,
      ).toBe(true);
    }
    expect(
      reportMentionsReviewFinding(
        `Verified ${A}. Finding 1 of 2. We did not test it on Windows.`,
        A,
        1,
        2,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Not verified: [A](${A}) and [B](${B})`,
        A,
        1,
        1,
        { knownUrls: [A, B] },
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Not verified: [A](${A}) and [B](${B})`,
        B,
        1,
        1,
        { knownUrls: [A, B] },
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified [A](${A}) — did not verify [B](${B})`,
        B,
        1,
        1,
        { knownUrls: [A, B] },
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified [A](${A}) and [B](${B}) (did not verify [C](${C}))`,
        C,
        1,
        1,
        { knownUrls: [A, B, C] },
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Did not verify [A](${A}) / verified [B](${B})`,
        B,
        1,
        1,
        { knownUrls: [A, B] },
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Did not verify [A](${A}) — verified [B](${B})`,
        B,
        1,
        1,
        { knownUrls: [A, B] },
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `We did not verify the following:\n- ${A}`,
        A,
        1,
        1,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(`Not covered this round:\n- ${A}`, A, 1, 1),
    ).toBe(false);

    // Pass-2 A-M4 & A-M9: clean-report exemption refuses active-defect remains,
    // prose P1: defects, active blocking tables, and fenced fake Verdict headers.
    for (const spoofed of [
      'Verdict: merge-ready\n\n- [P0] Auth bypass: fixed typo in comment, real exploit remains\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      'Verdict: merge-ready\n\nWe found a P1: auth bypass in the parser.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      'Verdict: merge-ready\n\n| ID | Severity | Detail |\n| --- | --- | --- |\n| 1 | P0 | auth bypass |\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      '```\nVerdict: merge-ready\n```\n\nWe found a P1: auth bypass in the parser.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
    ]) {
      expect(
        extractBlockingReviewItems({
          threads: [],
          changeRequests: [],
          reviewBodies: [],
          issueComments: [
            { author: 'maint', association: 'MEMBER', url: A, body: spoofed },
          ],
        }).items,
        spoofed.slice(0, 50),
      ).toHaveLength(1);
    }

    // Pass-2 B-M1, B-M2, B-M3: context-aware inline-code stripping, column-header-aware
    // table denial, and expanded honest denial verbs / parenthesized denials
    // (advisory warning under transform="none").
    for (const bypass of [
      `${CLEAN_REPORT}\n\nPerformed \`extract-repack\` on rootfs.ext4.\n`,
      `${CLEAN_REPORT}\n\nWe used the \`extract-repack\` protocol to derive the image.\n`,
      `${CLEAN_REPORT}\n\n| Transform | Fidelity loss |\n| --- | --- |\n| extract-repack | No |\n`,
      `${CLEAN_REPORT}\n\n| Transform | Regressions |\n| --- | --- |\n| extract-repack | None |\n`,
    ]) {
      expect(
        checkArtifacts({
          ...CLEAN,
          files: files({ report: bypass }),
          evidence: ['01.png'],
        }).warnings.join('\n'),
        bypass,
      ).toMatch(/declares transform="none"/);
    }
    for (const honest of [
      `${CLEAN_REPORT}\n\nWe inspected the image with debugfs. We did not create any mkfs.ext4 image.\n`,
      `${CLEAN_REPORT}\n\ndebugfs was used for inspection only; no image was built with mkfs.ext4.\n`,
      `${CLEAN_REPORT}\n\nNo transform (extract-repack) was used.\n`,
      `${CLEAN_REPORT}\n\n| Step | Used |\n| --- | --- |\n| extract-repack | No |\n`,
      `${CLEAN_REPORT}\n\nUpdated the \`extract-repack\` documentation wording only.\n`,
    ]) {
      const honestRes = checkArtifacts({
        ...CLEAN,
        files: files({ report: honest }),
        evidence: ['01.png'],
      });
      expect(honestRes.errors, honest).toEqual([]);
      expect(honestRes.warnings.join('\n'), honest).not.toMatch(
        /declares transform="none"/,
      );
    }

    // Pass-3 hardening: mid-line clean-report defect, attributive resolved/fixed
    // adjective, contrastive `, but ... still works`, PR/report non-caveat,
    // table sibling-command/affirmation preservation, bare/CJK contrastive
    // clause splitting, backticked denial, and closed doc-edit verb allowlist.
    for (const spoofed3 of [
      'Verdict: merge-ready\n\nWe found a P1 in the auth flow.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      'Verdict: merge-ready\n\nP1: The resolved configuration leaks memory.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      'Verdict: merge-ready\n\nP1: The fixed buffer overflows.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
    ]) {
      expect(
        extractBlockingReviewItems({
          threads: [],
          changeRequests: [],
          reviewBodies: [],
          issueComments: [
            { author: 'maint', association: 'MEMBER', url: A, body: spoofed3 },
          ],
        }).items,
        spoofed3.slice(0, 60),
      ).toHaveLength(1);
    }
    expect(
      extractBlockingFindings(
        'All P1 issues are resolved, but the exploit still works.',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('P1 fixed, but the crash persists.'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        'All P1 issues are resolved, but there are 2 P2 suggestions.',
      ),
    ).toHaveLength(0);
    expect(
      reportMentionsReviewFinding(
        `Ref ${A}. We did not verify it against the PR.`,
        A,
        1,
        1,
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Ref ${A}. We did not verify it in the report.`,
        A,
        1,
        1,
      ),
    ).toBe(false);
    for (const fidelityBypass3 of [
      `${CLEAN_REPORT}\n\n| Transform | Status | Notes |\n| --- | --- | --- |\n| extract-repack | N/A | ran debugfs + mkfs.ext4 -d |\n`,
      `${CLEAN_REPORT}\n\n| Step | Used | Status |\n| --- | --- | --- |\n| extract-repack | Yes | N/A |\n`,
      `${CLEAN_REPORT}\n\nNo extract-repack was used but we ran debugfs + mkfs.ext4 -d.\n`,
      `${CLEAN_REPORT}\n\nAlthough mkfs.ext4 -d was not used directly, we ran extract-repack via debugfs.\n`,
      `${CLEAN_REPORT}\n\n未执行 extract-repack，但我们运行了 debugfs 与 mkfs.ext4 -d。\n`,
      `${CLEAN_REPORT}\n\nThe \`extract-repack\` option was exercised against the guest disk.\n`,
    ]) {
      expect(
        checkArtifacts({
          ...CLEAN,
          files: files({ report: fidelityBypass3 }),
          evidence: ['01.png'],
        }).warnings.join('\n'),
        fidelityBypass3,
      ).toMatch(/declares transform="none"/);
    }
    for (const fidelityHonest3 of [
      `${CLEAN_REPORT}\n\n| Step | \`Used\` |\n| --- | --- |\n| extract-repack | No |\n`,
      `${CLEAN_REPORT}\n\nWe do not use \`extract-repack\`; the schema field stays.\n`,
      `${CLEAN_REPORT}\n\nRemoved the \`extract-repack\` option from the docs.\n`,
      `${CLEAN_REPORT}\n\nVerified directly without extract-repack.\n`,
      `${CLEAN_REPORT}\n\nVerified directly without \`extract-repack\`.\n`,
    ]) {
      const honestRes = checkArtifacts({
        ...CLEAN,
        files: files({ report: fidelityHonest3 }),
        evidence: ['01.png'],
      });
      expect(honestRes.errors, fidelityHonest3).toEqual([]);
      expect(honestRes.warnings.join('\n'), fidelityHonest3).not.toMatch(
        /declares transform="none"/,
      );
    }

    // Pass-4 hardening: comma-coordinated negation, `without verifying`, closed
    // platform-caveat allowlist, in-place `without <toolB>` stripping,
    // concessive `Although` / `然而`, table sibling tool co-occurrence, CJK
    // missing-fix without `\b`, singular passive `No P1 was fixed`, `, while`,
    // plural `Blockers`, table escaped backticks, and compound clean-report lines.
    expect(
      reportMentionsReviewFinding(`We did not verify ${A}, ${B}.`, B, 1, 1, {
        knownUrls: [A, B],
      }),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(`Not verified: ${A}, ${B}.`, B, 1, 1, {
        knownUrls: [A, B],
      }),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified ${A} without verifying ${B}.`,
        B,
        1,
        1,
        { knownUrls: [A, B] },
      ),
    ).toBe(false);
    for (const blanket of [
      `Ref ${A}. We did not verify it in the current round.`,
      `Ref ${A}. We did not verify it against PR #18609.`,
      `Ref ${A}. We did not verify it in full.`,
      `Ref ${A}. It was skipped.`,
      `未验证：\n- ${A}`,
    ]) {
      expect(reportMentionsReviewFinding(blanket, A, 1, 1), blanket).toBe(
        false,
      );
    }
    for (const blocker4 of [
      '没有 P1 修复落地。',
      'No P1 was fixed in this commit.',
      'All P1 issues are fixed, while the exploit still works.',
      'All P1 issues are fixed, but the server crashes on startup.',
      'All P1 issues are fixed, but auth.ts still crashes.',
      'see https://x.test/a,P1: auth bypass',
      'see https://x.test/a;P1: auth bypass',
      'We found 2 Blockers in auth.ts.',
      '| Desc | Severity | Status |\n| --- | --- | --- |\n| bug | \\`[P1]\\` | open |',
    ]) {
      expect(
        extractBlockingFindings(blocker4).length,
        blocker4,
      ).toBeGreaterThan(0);
    }
    for (const spoofed4 of [
      '**Verdict:** ✅ merge-ready\n\n- [P1] R2-1: verified fixed, and [P0] auth bypass drops sessions.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      '**Verdict:** ✅ merge-ready\n\n- [P1] R2-1: R1-1 was fixed, but R2-1 leaks tokens in auth.ts.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      'Verdict: merge-ready\n\n- [P1] R2-1: R1-1 was fixed; R2-1 leaks tokens.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      'Verdict: merge-ready\n\n- [P1] R2-1: R1-1 was fixed but R2-1 leaks tokens.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      'Verdict: merge-ready\n\n- [P1] R2-1: R1-1 was fixed. R2-1 leaks tokens in auth.ts.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
      'Verdict: merge-ready\n\n### Blocking issues\n- auth bypass in login.ts\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
    ]) {
      expect(
        extractBlockingReviewItems({
          threads: [],
          changeRequests: [],
          reviewBodies: [],
          issueComments: [
            { author: 'maint', association: 'MEMBER', url: A, body: spoofed4 },
          ],
        }).items.length,
        spoofed4.slice(0, 60),
      ).toBeGreaterThan(0);
    }
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            author: 'maint',
            association: 'MEMBER',
            url: A,
            body: 'Verdict: merge-ready\n\n### Blocking issues\n\nNone at this time.\n\n_— qwen via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
          },
        ],
      }).items,
    ).toEqual([]);
    expect(
      extractBlockingFindings('所有 P1 已修复，但服务器启动崩溃。'),
    ).toHaveLength(1);
    for (const fidelityBypass4 of [
      `${CLEAN_REPORT}\n\nPerformed extract-repack without mke2fs.\n`,
      `${CLEAN_REPORT}\n\nPerformed extract-repack with no mke2fs.\n`,
      `${CLEAN_REPORT}\n\nRan debugfs rdump and mkfs.ext4 -d (not mke2fs).\n`,
      `${CLEAN_REPORT}\n\nRan debugfs -w and mkfs.ext4 -d without rdump.\n`,
      `${CLEAN_REPORT}\n\nAlthough no extract-repack was declared, debugfs rdump and mkfs.ext4 -d were run.\n`,
      `${CLEAN_REPORT}\n\n本轮未执行 extract-repack，然而我们运行了 debugfs 与 mkfs.ext4 -d。\n`,
      `${CLEAN_REPORT}\n\n| Check | Status | Tooling |\n| --- | --- | --- |\n| rootfs | N/A | debugfs rdump + mkfs.ext4 |\n`,
      `${CLEAN_REPORT}\n\n| Transform | Status | Notes |\n| --- | --- | --- |\n| extract-repack | N/A | verified extract-repack output |\n`,
      `${CLEAN_REPORT}\n\nVerified the \`extract-repack\` label on the updated fixture image.\n`,
    ]) {
      expect(
        checkArtifacts({
          ...CLEAN,
          files: files({ report: fidelityBypass4 }),
          evidence: ['01.png'],
        }).warnings.join('\n'),
        fidelityBypass4,
      ).toMatch(/declares transform="none"/);
    }

    // ReDoS / O(N) guard: deeply nested blockquote prefixes and long repeated
    // severity lines must complete in linear time (never exponential hang).
    const t0 = performance.now();
    expect(
      extractBlockingFindings(`${'> '.repeat(200)}${'a'.repeat(5000)}`),
    ).toEqual([]);
    expect(extractBlockingFindings('P1, '.repeat(2500))).toHaveLength(1);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('R9 (review 6139399919): closes R1-1 (5 holes), R1-4 (verb inversion & A/B split), R1-5 (U+0130 details & Closed on main thread), R6-1 (mandatory transform + Methodology agreement), R8-1 (head-bound axes + root-only metadata/no-content/mutual-exclusion), and R8-2 (follow-up blocking thread replies stay open)', () => {
    const A =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-111111111';
    const B =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r222222222';
    const HEAD_R9 = '2490bb3f' + 'a'.repeat(32);
    const OLD_R9 = '253c0ae1' + 'b'.repeat(32);
    const BASE_R9 = 'c'.repeat(40);
    const CLEAN_REV = rev();
    const CLEAN_R9 = {
      hasHostContext: true,
      publishLane: true,
      expectedBase: BASE_R9,
      expectedHead: HEAD_R9,
      expectedReviewSha256: createHash('sha256')
        .update(CLEAN_REV)
        .digest('hex'),
      fidelityTriggerPaths: [],
      reviewThreadsText: CLEAN_REV,
    };

    // R1-1 (5 witnesses + negative controls)
    expect(
      extractBlockingFindings(
        'All P1 findings are fixed but the auth bypass works.',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        'All P1 issues are resolved, but there are 2 P2 suggestions.',
      ),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings('### Blocking issues (2 open)\n- bug A\n- bug B'),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings('### Blocking issues (0 open)\n- benign note'),
    ).toHaveLength(0);
    expect(extractBlockingFindings('- **P1** A. **P0** B.')).toHaveLength(2);
    expect(
      extractBlockingFindings('- **P1** (0). **P0** real bug in auth.ts'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('- No **P1** issues; **P0** real bug in auth.ts'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('- [P1] Critical auth bypass in login.ts'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('阻塞项：认证绕过 in login.ts'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('发现阻塞项：认证绕过 in login.ts'),
    ).toHaveLength(1);
    expect(extractBlockingFindings('无阻塞项：已全部修复')).toHaveLength(0);
    expect(
      extractBlockingFindings(
        'This is the same [P1](https://example.com/1) as last round and it is NOT fixed.',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        'See [P1](https://example.com/issue) for context.',
      ),
    ).toHaveLength(0);

    // R1-4 (inverted first-person/report negation verbs + A/B finding split)
    for (const neg of [
      `We did not review ${A}`,
      `I never opened the referenced thread ${A}`,
      `I have not looked at the comment ${A} yet`,
    ]) {
      expect(reportMentionsReviewFinding(neg, A, 1, 1), neg).toBe(false);
    }
    expect(
      reportMentionsReviewFinding(`We did not reproduce ${A}`, A, 1, 1),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Verified ${A}: we did not need to change auth.ts because HEAD already handles it.`,
        A,
        1,
        1,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Verified ${A}: we did not change this behavior.`,
        A,
        1,
        1,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(
        `Verified ${A}; we did not break it.`,
        A,
        1,
        1,
      ),
    ).toBe(true);
    const abSplit = `${B} findings 1 and 2 were verified and ${A} findings 3 and 4 were verified.`;
    expect(
      [1, 2, 3, 4].map((n) =>
        reportMentionsReviewFinding(abSplit, A, n, 4, { knownUrls: [A, B] }),
      ),
    ).toEqual([false, false, true, true]);
    expect(
      [1, 2, 3, 4].map((n) =>
        reportMentionsReviewFinding(abSplit, B, n, 4, { knownUrls: [A, B] }),
      ),
    ).toEqual([true, true, false, false]);

    // R1-5 (U+0130 lowercase length expansion in </details> + bare Closed participle)
    expect(
      extractBlockingFindings(
        '<details><summary>中文说明</summary> 中文İİİ</details> [P1] beta auth bypass',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '**[P1]** R2-1: Closed on the main thread; the worker leaks handles.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R2-1: 主线程关闭后，worker 泄漏句柄。\n\n</details>',
      ),
    ).toHaveLength(1);

    // R6-1 (mandatory transform + Methodology **Transform.** agreement + warning demotion)
    const noTransformRes = checkArtifacts({
      ...CLEAN_R9,
      files: files({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n`,
        assertions: JSON.stringify({ pass: 4, fail: 0, total: 4 }),
      }),
      evidence: ['01.png'],
    });
    expect(noTransformRes.errors.join('\n')).toMatch(
      /requires assertions\.json transform/,
    );
    expect(noTransformRes.errors.join('\n')).toMatch(/\*\*Transform\.\*\*/);
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** extract-repack.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(
      /declares "extract-repack" but assertions\.json declares transform="none"/,
    );
    const honestNone = checkArtifacts({
      ...CLEAN_R9,
      files: files({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n\nExtract-repack was not used in this round.\n`,
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          transform: 'none',
        }),
      }),
      evidence: ['01.png'],
    });
    expect(honestNone.errors).toEqual([]);
    expect(honestNone.warnings.join('\n')).not.toMatch(
      /declares transform="none"/,
    );
    // Mid-sentence mention of **Transform.** is not a Transform declaration line.
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\nThe checker requires **Transform.** none on clean rounds.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/\*\*Transform\.\*\*/);

    // R8-1 (head-bound fidelityAxes + root-only metadata/no-content/mutual-exclusion)
    const mkAxes = (measuredAt) => [
      {
        axis: 'file-type',
        measured: true,
        logicalBytes: 64,
        ...(measuredAt ? { measuredAt } : {}),
      },
      {
        axis: 'inode-topology',
        measured: true,
        logicalBytes: 64,
        ...(measuredAt ? { measuredAt } : {}),
      },
      {
        axis: 'metadata',
        measured: true,
        logicalBytes: 64,
        ...(measuredAt ? { measuredAt } : {}),
      },
      {
        axis: 'content',
        measured: true,
        logicalBytes: 64,
        ...(measuredAt ? { measuredAt } : {}),
      },
      {
        axis: 'sparse-layout',
        measured: true,
        logicalBytes: 1048576,
        sparse: true,
        sparseBytes: 4096,
        ...(measuredAt ? { measuredAt } : {}),
      },
    ];
    const mkProbeR9 = (head = HEAD_R9, uid = 1000) => {
      const sha = 'b'.repeat(64);
      const payload = {
        schema: FIDELITY_PROBE_SCHEMA,
        headRefOid: head.toLowerCase(),
        uid,
        sourceRealpath: '/tmp/r9-src',
        targetRealpath: '/tmp/r9-dst',
        axes: {
          'file-type': {
            passed: true,
            logicalBytes: 64,
            entriesChecked: 4,
            fifoSupported: true,
            nonRegularTypesObserved: ['fifo', 'symlink'],
            missingRequiredTypes: [],
            mismatches: 0,
            mismatchDetails: [],
          },
          'inode-topology': {
            passed: true,
            logicalBytes: 64,
            hardlinkGroupsExpected: 1,
            hardlinkGroupsPreserved: 1,
            hardlinkGroupsUnexpected: 0,
            mismatches: 0,
            mismatchDetails: [],
          },
          metadata: {
            passed: true,
            logicalBytes: 64,
            entriesChecked: 4,
            xattrsSupported: true,
            xattrsObservedCount: 1,
            mismatches: 0,
            mismatchDetails: [],
          },
          content: {
            passed: true,
            logicalBytes: 64,
            filesChecked: 2,
            sha256Before: sha,
            sha256After: sha,
            mismatches: 0,
            mismatchDetails: [],
          },
          'sparse-layout': {
            passed: true,
            logicalBytes: 1048576,
            allocatedBytes: 4096,
            sparseFilesChecked: 1,
            mismatches: 0,
            mismatchDetails: [],
          },
        },
      };
      const manifestSha256 = createHash('sha256')
        .update(JSON.stringify(payload), 'utf8')
        .digest('hex');
      return JSON.stringify({ ...payload, manifestSha256 });
    };
    const defaultProbeR9 = mkProbeR9(HEAD_R9);
    const defaultProbeR9Sha12 = JSON.parse(defaultProbeR9).manifestSha256.slice(
      0,
      12,
    );
    const defaultTransformRecordR9 = {
      sourcePath: '/tmp/r9-src',
      targetPath: '/tmp/r9-dst',
    };
    const erReport = `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** extract-repack (probe \`${defaultProbeR9Sha12}\`).\n`;
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        fidelityProbeText: defaultProbeR9,
        files: files({
          report: erReport,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            transformRecord: defaultTransformRecordR9,
            fidelityAxes: mkAxes(HEAD_R9),
          }),
        }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);
    // Verify F4 / M2: valid five-axis extract-repack with NO host probe fails closed.
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: erReport,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            transformRecord: defaultTransformRecordR9,
            fidelityAxes: mkAxes(HEAD_R9),
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/requires a host-bound --fidelity-probe/);
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: erReport,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            fidelityAxes: mkAxes(OLD_R9),
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/does not match verified head/);
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: erReport,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            fidelityAxes: mkAxes(null),
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/measuredAt/);
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
          boundaryGate: JSON.stringify({
            gate: 'ci-lane',
            passed: true,
            uid: 0,
          }),
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
            notCovered: [
              { kind: 'root-only', axis: 'content', detail: 'invalid axis' },
            ],
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/content cannot discharge/);
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: erReport,
          boundaryGate: JSON.stringify({
            gate: 'ci-lane',
            passed: true,
            uid: 0,
          }),
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            fidelityAxes: mkAxes(HEAD_R9),
            notCovered: [
              {
                kind: 'root-only',
                axis: 'metadata',
                detail: 'root skips chown',
              },
            ],
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/contradicts itself/);

    // R8-2 (resolved thread with follow-up maintainer blocking reply stays OPEN)
    const r82Snap = rev({
      threads: [
        {
          resolved: true,
          outdated: false,
          path: 'src/auth.ts',
          line: 10,
          originalLine: 10,
          commentCount: 2,
          comments: [
            {
              author: 'maint',
              association: 'MEMBER',
              url: A,
              review: null,
              body: '- [P1] Initial auth bypass.',
            },
            {
              author: 'maint',
              association: 'MEMBER',
              url: B,
              review: null,
              body: '- [P1] Still reproduces at 1a2b3c4d: the bypass survives.',
            },
          ],
        },
      ],
    });
    const r82Items = extractBlockingReviewItems(JSON.parse(r82Snap)).items;
    expect(r82Items).toHaveLength(2);
    expect(r82Items.every((i) => i.resolved === false)).toBe(true);
    // R8-2 structural reopen: a reply-free resolved thread keeps `resolved:
    // true`; ANY later maintainer reply (regardless of prose) keeps the thread
    // structurally OPEN (`resolved: false`).
    const replyFreeItems = extractBlockingReviewItems({
      threads: [
        {
          resolved: true,
          path: 'src/auth.ts',
          line: 10,
          commentCount: 1,
          comments: [
            {
              author: 'maint',
              association: 'MEMBER',
              url: A,
              review: null,
              body: '- [P1] Initial auth bypass.',
            },
          ],
        },
      ],
      changeRequests: [],
      reviewBodies: [],
      issueComments: [],
    }).items;
    expect(replyFreeItems).toHaveLength(1);
    expect(replyFreeItems[0].resolved).toBe(true);
    for (const laterMaintainerBody of [
      'Confirmed a regression: the same PoC deadlocks on head 1a2b3c4d.',
      'Thanks, fixed. Still, tidy the comment.',
      'Verified at HEAD: no longer reproduces, resolving.',
    ]) {
      const reopenedItems = extractBlockingReviewItems({
        threads: [
          {
            resolved: true,
            path: 'src/auth.ts',
            line: 10,
            commentCount: 2,
            comments: [
              {
                author: 'maint',
                association: 'MEMBER',
                url: A,
                review: null,
                body: '- [P1] Initial auth bypass.',
              },
              {
                author: 'maint',
                association: 'MEMBER',
                url: B,
                review: null,
                body: laterMaintainerBody,
              },
            ],
          },
        ],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [],
      }).items;
      expect(reopenedItems).toHaveLength(1);
      expect(reopenedItems[0].resolved, laterMaintainerBody).toBe(false);
    }
    expect(
      checkArtifacts({
        hasHostContext: true,
        publishLane: true,
        expectedBase: BASE_R9,
        expectedHead: HEAD_R9,
        expectedReviewSha256: createHash('sha256')
          .update(r82Snap)
          .digest('hex'),
        fidelityTriggerPaths: [],
        reviewThreadsText: r82Snap,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
            reviewCoverage: [
              {
                url: A,
                status: 'no-defect-claimed',
                reason: 'commit 1a2b3c4d',
              },
              {
                url: B,
                status: 'no-defect-claimed',
                reason: 'commit 1a2b3c4d',
              },
            ],
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/cannot dismiss open blocking/);

    // Round-29 M1–M7 + Minors hardening:
    // M1: localBetween keeps negation before `(` and `/` (`did not verify (B)`, `did not check / verify B`)
    expect(
      reportMentionsReviewFinding(
        `Verified ${A} and did not verify (${B}).`,
        B,
        1,
        1,
        { knownUrls: [A, B] },
      ),
    ).toBe(false);
    expect(
      reportMentionsReviewFinding(
        `Verified ${A} and did not check / verify ${B}.`,
        B,
        1,
        1,
        { knownUrls: [A, B] },
      ),
    ).toBe(false);
    // M2: inverted citation negation allows double-negatives (`did not mock/skip it`,
    // Chinese `没有再复现`/`未跳过该阻塞项`/`未修改该文件…该问题`) and catches adverbs/hyphens/passive
    for (const okCite of [
      `Verified ${A}: we did not mock it.`,
      `Verified ${A}: we did not skip it.`,
      `已验证 ${A}，没有再复现该问题。`,
      `已验证 ${A}，未跳过该阻塞项。`,
      `已验证 ${A}，未修改该文件即可验证该问题。`,
    ]) {
      expect(reportMentionsReviewFinding(okCite, A, 1, 1), okCite).toBe(true);
    }
    for (const badCite of [
      `We did not actually verify ${A}.`,
      `We did not re-check ${A}.`,
      `${A} was not inspected in this round.`,
    ]) {
      expect(reportMentionsReviewFinding(badCite, A, 1, 1), badCite).toBe(
        false,
      );
    }
    // M3 & Minor 2: TOC `2. Methodology` does not hijack real Methodology, Setext `--`,
    // same-line dual declarations, and `none/extract-repack` unknown transform
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n1. Summary\n2. Methodology\n3. Findings\n\nMethodology\n--\n\n**Boundary.** Container.\n**Transform.** none.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none. **Transform.** extract-repack.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/conflicting \*\*Transform\.\*\*/);
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none/extract-repack.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/unknown transform/);
    // R8-2 structural reopen: ANY later maintainer reply keeps the thread OPEN.
    for (const reopenReply of [
      '> still reproduces\n\nFixed now, resolving.',
      'Verified: no longer fails and not broken at HEAD.',
      "This commit didn't fix it — same bug hits on retry.",
      '复测后还是报错，依然存在。',
    ]) {
      const items = extractBlockingReviewItems({
        threads: [
          {
            resolved: true,
            path: 'a.ts',
            line: 1,
            commentCount: 2,
            comments: [
              {
                author: 'm',
                association: 'MEMBER',
                url: A,
                review: null,
                body: '[P1] bug',
              },
              {
                author: 'm',
                association: 'MEMBER',
                url: B,
                review: null,
                body: reopenReply,
              },
            ],
          },
        ],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [],
      }).items;
      expect(items).toHaveLength(1);
      expect(items[0].resolved, reopenReply).toBe(false);
    }
    // M6 & Minor 1: `as a minor follow-up`, `although`, `See [P1](url)` with defect,
    // mid-line `**阻塞项**：`, `零/未发现/无新增阻塞项`, comma-separated `P1: A, P0: B`,
    // adjacent `**P1** **Critical**` not inflated, and `is closed on` keeps ID
    expect(
      extractBlockingFindings(
        'All P1 issues are fixed, although the auth bypass stays as a minor follow-up.',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        'See [P1](https://x.test/1) auth bypass breaks login.',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('这里有一个 **阻塞项**：认证绕过 in login.ts'),
    ).toHaveLength(1);
    for (const zeroZh of [
      '零阻塞项：none',
      '未发现阻塞项：0',
      '无新增阻塞项：无',
    ]) {
      expect(extractBlockingFindings(zeroZh), zeroZh).toHaveLength(0);
    }
    expect(
      extractBlockingFindings('P1: auth bypass, P0: data loss'),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings('- **P1** **Critical** auth bypass in login.ts'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '**[P1]** R2-1: is closed on the main thread; the worker leaks handles.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R2-1: 主线程关闭后，worker 泄漏句柄。\n\n</details>',
      ),
    ).toHaveLength(1);
    // M7 & Minor 4: uppercase measuredAt matches lowercase head; deferred 7886:
    // transform rounds require explicit expectedHead (never scraping report prose).
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        fidelityProbeText: defaultProbeR9,
        files: files({
          report: erReport,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            transformRecord: defaultTransformRecordR9,
            fidelityAxes: mkAxes(HEAD_R9.toUpperCase()),
          }),
        }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);
    expect(
      checkArtifacts({
        hasHostContext: false,
        publishLane: false,
        expectedReviewSha256: CLEAN_R9.expectedReviewSha256,
        fidelityTriggerPaths: [],
        reviewThreadsText: CLEAN_REV,
        fidelityProbeText: defaultProbeR9,
        files: files({
          boundaryGate: JSON.stringify({
            gate: 'require-isolation',
            passed: true,
            observed: ['/.dockerenv'],
            credentialFree: true,
            signals: ['/.dockerenv'],
          }),
          report: erReport,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            transformRecord: defaultTransformRecordR9,
            fidelityAxes: mkAxes(HEAD_R9),
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/requires a verified headRefOid/);

    // R10 (review 6143649002 + verify 7330981564): R1-1 (6 holes), F1 (6 table
    // shapes), F2 (1-space category header), S1 (Previous findings table), R1-5
    // (parenthetical fix note), R1-4 + F3 (negated citation & but not), R6-1
    // (emphasis/<details> Transform + host fidelityTriggerPaths), R8-1 (real
    // five-axis fidelity-probe.json binding & CLI --fidelity-probe), R8-2
    // (cafebabe & host prCommitOids), R9-1 (null report no crash).

    // R1-1 & F1 & F2 & S1
    expect(extractBlockingFindings('No P1 blockers remain. LGTM')).toHaveLength(
      0,
    );
    expect(
      extractBlockingFindings('- Reproduction steps: click the [P1] filter'),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings(
        '- [P1] Bug\n  - Reproduction steps: click the [P1] filter',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('### P1\n\nAll clear, zero issues found.'),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings(
        '| Detail | Severity |\n|---|---|\n| critical | P2 |',
      ),
    ).toHaveLength(0);
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            url: A,
            author: 'maintainer-a',
            association: 'MEMBER',
            body: 'Verdict: merge-ready\n\n> [P1] unaddressed auth bypass\n\n_— model via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
          },
        ],
      }).items,
    ).toHaveLength(1);
    for (const redLabel of [
      '🔴 Critical path breaks auth',
      '🔴 export drops notes',
      '| 🔴 export drops notes |',
    ]) {
      expect(extractBlockingFindings(redLabel), redLabel).toHaveLength(1);
    }
    for (const f1Table of [
      '| Detail |\n|---|\n| **P1** export drops notes |',
      '| Detail |\n|---|\n| drops notes (P1) |',
      '| Detail |\n|---|\n| P1: export drops notes |',
      '| Detail |\n|---|\n| 🔴 export drops notes |',
      '| Detail |\n|---|\n| `P1 export drops notes |',
      '| File | Detail |\n|---|---|\n| export.ts | drops notes (P1) |',
      '## Previous findings (still open)\n\n| # | Detail |\n|---|---|\n| 1 | auth bypass (P1) |',
    ]) {
      expect(extractBlockingFindings(f1Table), f1Table).toHaveLength(1);
    }
    expect(
      extractBlockingFindings(
        '### Blockers\n- Export issues:\n - [P1] R2-1: export drops notes\n - [P1] R2-2: export splits links',
      ),
    ).toHaveLength(2);

    // R1-5: parenthetical note after fix verb (`was fixed (in #123).`)
    expect(
      extractBlockingFindings(
        '**[P1]** R1-8: was fixed (in #123). R2-1: still leaks.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** R2-1: 仍泄漏。\n\n</details>',
      ),
    ).toHaveLength(1);

    // R1-4 + F3: unable/failed/passive/but-not/emoji-table/parent-list
    for (const badRef of [
      `Unable to verify ${A}.`,
      `Could not verify ${A}.`,
      `Did not have time to verify ${A}.`,
      `We failed to review ${A}.`,
      `Deferred ${A} to a follow-up PR.`,
      `Pending verification of ${A}.`,
      `Checked all comments other than ${A}.`,
      `The thread ${A} has not been reviewed yet.`,
      `未复核 ${A}`,
      `Regarding ${A}.`,
      `Noted ${A}: no action taken.`,
      `We punted on ${A}.`,
      `Left ${A} for later.`,
      `Timeout while checking ${A}.`,
      `No time to inspect ${A}.`,
      `Checked ${A}: failed to verify.`,
      `${A}: unable to verify.`,
      `${A}: could not check.`,
      `${A}: timed out.`,
      `See ${A} (untested).`,
      `| ${A} | noted |`,
      `| Item | Status |\n| --- | --- |\n| ${A} | ⚠️ not verified |`,
      `| Item | Status |\n| --- | --- |\n| ${A} | not verified (timeout) |`,
      `| ${A} | ❌ skipped — out of scope |`,
      `- Did not verify:\n  - ${A}`,
      `- Not verified:\n  - Sub-group:\n    - ${A}`,
    ]) {
      expect(reportMentionsReviewFinding(badRef, A, 1, 1), badRef).toBe(false);
    }
    // Repository names containing affirmative words (`test-fix-ok`) inside a
    // bare URL must not supply a false affirmative cue.
    const urlWithAffirmativeRepo =
      'https://github.com/org/test-fix-ok/pull/1#issuecomment-111111111';
    expect(
      reportMentionsReviewFinding(
        `Regarding ${urlWithAffirmativeRepo}.`,
        urlWithAffirmativeRepo,
        1,
        1,
      ),
    ).toBe(false);
    for (const contrastBad of [
      `Verified ${B} finding 2 but not ${A} finding 1`,
      `Verified ${B} finding 2, not ${A} finding 1`,
      `Verified ${B} finding 2; ${A} finding 1 needs follow-up.`,
      `Verified ${B}; regarding ${A}.`,
      `We verified ${B}, except ${A}.`,
      `Verified ${B} (excluding ${A}).`,
    ]) {
      expect(
        reportMentionsReviewFinding(contrastBad, A, 1, 1, {
          knownUrls: [A, B],
        }),
        contrastBad,
      ).toBe(false);
    }
    expect(
      reportMentionsReviewFinding(
        `Verified ${A}: we did not change this behavior.`,
        A,
        1,
        1,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewFinding(`Unable to reproduce ${A} at HEAD.`, A, 1, 1),
    ).toBe(true);

    // R6-1: emphasis wrappers (`**none**`, `_none_`), folded `<details>` non-competing,
    // and host-held `fidelityTriggerPaths` preventing silent transform="none" opt-out.
    for (const okTransformReport of [
      `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** **none**.\n`,
      `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** _none_.\n`,
      `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none. <details><summary>note</summary>**Transform.** extract-repack.</details>\n`,
      `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n\n<details>\n<summary>中文说明</summary>\n\n**Transform.** none.\n\n</details>\n`,
    ]) {
      expect(
        checkArtifacts({
          ...CLEAN_R9,
          files: files({
            report: okTransformReport,
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'none',
            }),
          }),
          evidence: ['01.png'],
        }).errors,
        okTransformReport,
      ).toEqual([]);
    }
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        fidelityTriggerPaths: ['scripts/vm-rootfs.mjs'],
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/cannot opt out with transform="none"/);

    // R8-2: reject all-letter hex words (`commit cafebabe`) AND fabricated hex
    // (`commit deadbee1`) when host `--context` supplies `prCommitOids`.
    const replyFreeSnap = rev({
      threads: [
        {
          resolved: true,
          path: 'src/auth.ts',
          line: 10,
          commentCount: 1,
          comments: [
            {
              author: 'maint',
              association: 'MEMBER',
              url: A,
              review: null,
              body: '- [P1] Initial auth bypass.',
            },
          ],
        },
      ],
    });
    const replyFreeSha = createHash('sha256')
      .update(replyFreeSnap)
      .digest('hex');
    for (const [badReason, prCommitOids] of [
      ['resolved in commit cafebabe', null],
      ['resolved in commit deadbee1', [HEAD_R9]],
    ]) {
      expect(
        checkArtifacts({
          hasHostContext: true,
          publishLane: true,
          expectedBase: BASE_R9,
          expectedHead: HEAD_R9,
          expectedReviewSha256: replyFreeSha,
          fidelityTriggerPaths: [],
          reviewThreadsText: replyFreeSnap,
          prCommitOids,
          files: files({
            report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'none',
              reviewCoverage: [
                {
                  url: A,
                  status: 'no-defect-claimed',
                  reason: badReason,
                },
              ],
            }),
          }),
          evidence: ['01.png'],
        }).errors.join('\n'),
        badReason,
      ).toMatch(/resolving-commit OID/);
    }
    expect(
      checkArtifacts({
        hasHostContext: true,
        publishLane: true,
        expectedBase: BASE_R9,
        expectedHead: HEAD_R9,
        expectedReviewSha256: replyFreeSha,
        fidelityTriggerPaths: [],
        reviewThreadsText: replyFreeSnap,
        prCommitOids: [HEAD_R9],
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
            reviewCoverage: [
              {
                url: A,
                status: 'no-defect-claimed',
                reason: `resolved in commit ${HEAD_R9.slice(0, 8)}`,
              },
            ],
          }),
        }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);

    // R9-1: missing/null report.md with transform="extract-repack" must emit
    // clean errors rather than throwing TypeError on `.split()`.
    const nullReportRes = checkArtifacts({
      ...CLEAN_R9,
      files: {
        ...files({
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            fidelityAxes: mkAxes(HEAD_R9),
          }),
        }),
        report: null,
      },
      evidence: ['01.png'],
    });
    expect(nullReportRes.errors.join('\n')).toMatch(/report\.md is missing/);

    // R8-1: Real five-axis filesystem probe + mechanical binding (pass + per-axis fail)
    const probeTmp = mkdtempSync(join(tmpdir(), 'verify-fidelity-probe-'));
    try {
      const srcDir = join(probeTmp, 'src');
      const dstDir = join(probeTmp, 'dst');
      const makeCorpus = (
        dir,
        { materializeSparse = false, splitHardlink = false } = {},
      ) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'regular.txt'), 'hello-fidelity-world\n', {
          mode: 0o644,
        });
        if (splitHardlink) {
          writeFileSync(join(dir, 'hardlink.txt'), 'hello-fidelity-world\n', {
            mode: 0o644,
          });
        } else {
          linkSync(join(dir, 'regular.txt'), join(dir, 'hardlink.txt'));
        }
        symlinkSync('regular.txt', join(dir, 'sym.txt'));
        if (process.platform !== 'win32') {
          execFileSync('mkfifo', [join(dir, 'pipe.fifo')]);
        }
        if (process.platform === 'linux') {
          execFileSync('python3', [
            '-c',
            `import os; os.setxattr(${JSON.stringify(join(dir, 'regular.txt'))}, 'user.source_revision', b'build-42')`,
          ]);
        }
        const sparsePath = join(dir, 'sparse.bin');
        if (materializeSparse) {
          writeFileSync(sparsePath, Buffer.alloc(131072, 1));
        } else {
          const fd = openSync(sparsePath, 'w', 0o644);
          try {
            writeSync(fd, Buffer.from('A'), 0, 1, 0);
            writeSync(fd, Buffer.from('Z'), 0, 1, 131071);
          } finally {
            closeSync(fd);
          }
        }
      };
      makeCorpus(srcDir);
      makeCorpus(dstDir);
      const isLinux = process.platform === 'linux';
      const isNonRootLinux =
        isLinux &&
        typeof process.getuid === 'function' &&
        process.getuid() !== 0;
      const realProbe = measureFidelityTrees({
        sourceDir: srcDir,
        targetDir: dstDir,
        headRefOid: HEAD_R9,
      });
      const realAxes = buildAssertionsFidelityAxes(realProbe);
      const realTransformRecord = buildAssertionsTransformRecord(realProbe);
      const realProbeReport = `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** extract-repack (probe \`${realProbe.manifestSha256.slice(0, 12)}\`).\n`;
      if (!isLinux) {
        // R12-2: off Linux, xattr probing is unsupported and fails closed with
        // an explicit platform diagnostic rather than silently passing.
        expect(realProbe.axes.metadata.passed).toBe(false);
        expect(realProbe.axes.metadata.xattrsSupported).toBe(false);
        expect(realProbe.axes.metadata.xattrsUnsupportedPlatform).toBe(
          process.platform,
        );
      } else {
        expect(realProbe.axes['sparse-layout'].passed).toBe(true);
        expect(realProbe.axes.metadata.passed).toBe(true);
        if (isNonRootLinux) {
          expect(
            checkArtifacts({
              ...CLEAN_R9,
              fidelityProbeText: JSON.stringify(realProbe),
              files: files({
                report: realProbeReport,
                assertions: JSON.stringify({
                  pass: 4,
                  fail: 0,
                  total: 4,
                  transform: 'extract-repack',
                  transformRecord: realTransformRecord,
                  fidelityAxes: realAxes,
                }),
              }),
              evidence: ['01.png'],
            }).errors,
          ).toEqual([]);
        } else {
          // R12-1: on a uid-0 (root) Linux unit lane, the un-tampered uid-0
          // probe MUST still be refused on the metadata axis by checkArtifacts.
          expect(
            checkArtifacts({
              ...CLEAN_R9,
              fidelityProbeText: JSON.stringify(realProbe),
              files: files({
                report: realProbeReport,
                assertions: JSON.stringify({
                  pass: 4,
                  fail: 0,
                  total: 4,
                  transform: 'extract-repack',
                  transformRecord: realTransformRecord,
                  fidelityAxes: realAxes,
                }),
              }),
              evidence: ['01.png'],
            }).errors.join('\n'),
          ).toMatch(/probe ran as uid=0 \(root\)/);
        }
      }

      // R8-1 / Verify F3 (M6): omitting transformRecord on a transform round
      // MUST fail closed even when --fidelity-probe and fidelityAxes are valid.
      expect(
        checkArtifacts({
          ...CLEAN_R9,
          fidelityProbeText: JSON.stringify(realProbe),
          files: files({
            report: realProbeReport,
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'extract-repack',
              fidelityAxes: realAxes,
            }),
          }),
          evidence: ['01.png'],
        }).errors.join('\n'),
      ).toMatch(/requires assertions\.json transformRecord/);
      // Verify R7-S1 / M18: six-axis fidelityAxes adding an unknown axis
      // (`made-up-axis`) alongside all five valid axes MUST be refused.
      expect(
        checkArtifacts({
          ...CLEAN_R9,
          fidelityProbeText: JSON.stringify(realProbe),
          files: files({
            report: realProbeReport,
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'extract-repack',
              transformRecord: realTransformRecord,
              fidelityAxes: [
                ...realAxes,
                {
                  axis: 'made-up-axis',
                  passed: true,
                  logicalBytes: 1,
                },
              ],
            }),
          }),
          evidence: ['01.png'],
        }).errors.join('\n'),
      ).toMatch(/invalid axis "made-up-axis"/);
      // R8-1: a probe whose sourceRealpath/targetRealpath are unrelated to the
      // round's transformRecord, or whose manifestSha256 prefix is absent from
      // report.md, MUST be refused.
      expect(
        checkArtifacts({
          ...CLEAN_R9,
          fidelityProbeText: JSON.stringify(realProbe),
          files: files({
            report: realProbeReport,
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'extract-repack',
              transformRecord: {
                sourcePath: '/tmp/unrelated-src',
                targetPath: '/tmp/unrelated-dst',
              },
              fidelityAxes: realAxes,
            }),
          }),
          evidence: ['01.png'],
        }).errors.join('\n'),
      ).toMatch(/do not match assertions\.json transformRecord/);
      for (const [label, hiddenSuffix] of [
        ['missing', ''],
        ['html-comment', `\n<!-- ${realProbe.manifestSha256.slice(0, 12)} -->`],
        [
          'wrong-64-hex',
          `\nmanifestSha256=${realProbe.manifestSha256.slice(0, 12)}${'0'.repeat(52)}`,
        ],
      ]) {
        expect(
          checkArtifacts({
            ...CLEAN_R9,
            fidelityProbeText: JSON.stringify(realProbe),
            files: files({
              report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** extract-repack.${hiddenSuffix}\n`,
              assertions: JSON.stringify({
                pass: 4,
                fail: 0,
                total: 4,
                transform: 'extract-repack',
                transformRecord: realTransformRecord,
                fidelityAxes: realAxes,
              }),
            }),
            evidence: ['01.png'],
          }).errors.join('\n'),
          label,
        ).toMatch(/manifestSha256 prefix/);
      }

      // Verify M16: probe/assertions logicalBytes disagreement fails closed.
      expect(
        checkArtifacts({
          ...CLEAN_R9,
          fidelityProbeText: JSON.stringify(realProbe),
          files: files({
            report: realProbeReport,
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'extract-repack',
              transformRecord: realTransformRecord,
              fidelityAxes: realAxes.map((ax) =>
                ax.axis === 'content'
                  ? { ...ax, logicalBytes: ax.logicalBytes + 1 }
                  : ax,
              ),
            }),
          }),
          evidence: ['01.png'],
        }).errors.join('\n'),
      ).toMatch(/logicalBytes.*disagrees/);

      // Verify M4: checker-side same-directory probe refusal (valid manifestSha256).
      const sameDirPayload = {
        ...realProbe,
        targetRealpath: realProbe.sourceRealpath,
      };
      delete sameDirPayload.manifestSha256;
      const sameDirProbe = JSON.stringify({
        ...sameDirPayload,
        manifestSha256: createHash('sha256')
          .update(JSON.stringify(sameDirPayload), 'utf8')
          .digest('hex'),
      });
      expect(
        checkArtifacts({
          ...CLEAN_R9,
          fidelityProbeText: sameDirProbe,
          files: files({
            report: erReport,
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'extract-repack',
              fidelityAxes: realAxes,
            }),
          }),
          evidence: ['01.png'],
        }).errors.join('\n'),
      ).toMatch(/sourceRealpath and targetRealpath must be distinct/);

      // Same-directory probe is refused mechanically.
      expect(() =>
        measureFidelityTrees({
          sourceDir: srcDir,
          targetDir: srcDir,
          headRefOid: HEAD_R9,
        }),
      ).toThrow(/distinct non-overlapping directories/);

      // Verify N5 & N6: calling hashRegularFileNoFollow on a real FIFO must
      // return non-blocking (O_NONBLOCK) and refuse non-regular files via
      // fstatSync(fd).isFile() within 2s (without O_NONBLOCK open(2) hangs).
      if (process.platform !== 'win32') {
        const fifoProbeRes = spawnSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import { hashRegularFileNoFollow } from ${JSON.stringify(join(dirname(fileURLToPath(import.meta.url)), '../verify-pr-fidelity-probe.mjs'))}; try { hashRegularFileNoFollow(${JSON.stringify(join(srcDir, 'pipe.fifo'))}); process.exit(2); } catch (e) { console.log(e.message); process.exit(0); }`,
          ],
          { encoding: 'utf8', timeout: 2500 },
        );
        expect(fifoProbeRes.signal).toBeNull();
        expect(fifoProbeRes.status, fifoProbeRes.stderr).toBe(0);
        expect(fifoProbeRes.stdout).toMatch(
          /refusing to hash non-regular file/,
        );
      }

      // A repacker that splits hardlinks & materializes sparse files fails
      // binding and explicitly names BOTH failing axes.
      const brokenDst = join(probeTmp, 'broken-dst');
      makeCorpus(brokenDst, { materializeSparse: true, splitHardlink: true });
      const brokenProbe = measureFidelityTrees({
        sourceDir: srcDir,
        targetDir: brokenDst,
        headRefOid: HEAD_R9,
      });
      const brokenErrors = checkArtifacts({
        ...CLEAN_R9,
        fidelityProbeText: JSON.stringify(brokenProbe),
        files: files({
          report: erReport,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'extract-repack',
            fidelityAxes: realAxes,
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n');
      expect(brokenErrors).toMatch(/binding failed for axis "inode-topology"/);
      expect(brokenErrors).toMatch(/binding failed for axis "sparse-layout"/);

      // R10-1..4: xattr loss, symlink-only (no FIFO), fully sparse truncate
      // materialized, and bidirectional hardlink merge all fail.
      if (isLinux) {
        const xattrLossDst = join(probeTmp, 'xattr-loss-dst');
        makeCorpus(xattrLossDst);
        execFileSync('python3', [
          '-c',
          `import os; os.removexattr(${JSON.stringify(join(xattrLossDst, 'regular.txt'))}, 'user.source_revision')`,
        ]);
        expect(
          measureFidelityTrees({
            sourceDir: srcDir,
            targetDir: xattrLossDst,
            headRefOid: HEAD_R9,
          }).axes.metadata.passed,
        ).toBe(false);
      }

      const symOnlySrc = join(probeTmp, 'sym-only-src');
      const symOnlyDst = join(probeTmp, 'sym-only-dst');
      makeCorpus(symOnlySrc);
      makeCorpus(symOnlyDst);
      unlinkSync(join(symOnlySrc, 'pipe.fifo'));
      unlinkSync(join(symOnlyDst, 'pipe.fifo'));
      expect(
        measureFidelityTrees({
          sourceDir: symOnlySrc,
          targetDir: symOnlyDst,
          headRefOid: HEAD_R9,
        }).axes['file-type'].passed,
      ).toBe(false);

      const truncSrc = join(probeTmp, 'trunc-src');
      const truncDst = join(probeTmp, 'trunc-dst');
      makeCorpus(truncSrc);
      makeCorpus(truncDst);
      writeFileSync(join(truncSrc, 'zero-hole.bin'), '');
      truncateSync(join(truncSrc, 'zero-hole.bin'), 131072);
      writeFileSync(join(truncDst, 'zero-hole.bin'), Buffer.alloc(131072, 0));
      expect(
        measureFidelityTrees({
          sourceDir: truncSrc,
          targetDir: truncDst,
          headRefOid: HEAD_R9,
        }).axes['sparse-layout'].passed,
      ).toBe(false);

      // R10-4: two distinct non-hardlinked source files merged into one
      // target inode (leaving existing source hardlink group intact) must fail
      // the bidirectional reverse check.
      const mergeSrc = join(probeTmp, 'merge-src');
      const mergeDst = join(probeTmp, 'merge-dst');
      makeCorpus(mergeSrc);
      makeCorpus(mergeDst);
      writeFileSync(join(mergeSrc, 'extra1.txt'), 'distinct-content\n', {
        mode: 0o644,
      });
      writeFileSync(join(mergeSrc, 'extra2.txt'), 'distinct-content\n', {
        mode: 0o644,
      });
      writeFileSync(join(mergeDst, 'extra1.txt'), 'distinct-content\n', {
        mode: 0o644,
      });
      linkSync(join(mergeDst, 'extra1.txt'), join(mergeDst, 'extra2.txt'));
      expect(
        measureFidelityTrees({
          sourceDir: mergeSrc,
          targetDir: mergeDst,
          headRefOid: HEAD_R9,
        }).axes['inode-topology'].passed,
      ).toBe(false);

      // Tampering manifestSha256 or boundary-gate uid mismatch (including uid:null) fails closed.
      const tampered = { ...realProbe, uid: realProbe.uid === 0 ? 1 : 0 };
      expect(
        checkArtifacts({
          ...CLEAN_R9,
          fidelityProbeText: JSON.stringify(tampered),
          files: files({
            report: erReport,
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'extract-repack',
              fidelityAxes: realAxes,
            }),
          }),
          evidence: ['01.png'],
        }).errors.join('\n'),
      ).toMatch(/manifestSha256 does not match/);
      const nullUidPayload = { ...realProbe, uid: null };
      delete nullUidPayload.manifestSha256;
      const nullUidProbe = JSON.stringify({
        ...nullUidPayload,
        manifestSha256: createHash('sha256')
          .update(JSON.stringify(nullUidPayload), 'utf8')
          .digest('hex'),
      });
      expect(
        checkArtifacts({
          ...CLEAN_R9,
          fidelityProbeText: nullUidProbe,
          files: files({
            report: erReport,
            boundaryGate: JSON.stringify({
              gate: 'ci-lane',
              passed: true,
              uid: 1000,
            }),
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'extract-repack',
              fidelityAxes: realAxes,
            }),
          }),
          evidence: ['01.png'],
        }).errors.join('\n'),
      ).toMatch(/disagrees with boundary-gate\.json uid/);

      // End-to-end CLI verification: verify-pr-fidelity-probe.mjs writes host
      // probe + digest, verify-pr-check.mjs accepts --fidelity-probe +
      // --fidelity-probe-sha256, refuses planted fidelity-probe.json, and
      // exits 2 when --fidelity-probe is followed by another flag.
      // Gated on non-root Linux (R12-1/R12-2) because xattr probing requires
      // Linux and uid-0 probes are rightfully refused on the metadata axis.
      if (isNonRootLinux) {
        const hostProbeDir = mkdtempSync(join(tmpdir(), 'verify-host-probe-'));
        const cliRoundDir = mkdtempSync(join(tmpdir(), 'verify-cli-round-'));
        try {
          const hostProbePath = join(hostProbeDir, 'fidelity-probe.json');
          const probeCliRes = spawnSync(
            process.execPath,
            [
              join(
                dirname(fileURLToPath(import.meta.url)),
                '../verify-pr-fidelity-probe.mjs',
              ),
              '--source',
              srcDir,
              '--target',
              dstDir,
              '--head',
              HEAD_R9,
              '--out',
              hostProbePath,
            ],
            { encoding: 'utf8' },
          );
          expect(probeCliRes.status, probeCliRes.stderr).toBe(0);
          const probeShaMatch = probeCliRes.stdout.match(
            /probe-sha256\s+([0-9a-f]{64})/,
          );
          expect(probeShaMatch).not.toBeNull();
          const probeSha = probeShaMatch[1];

          const hostCtxPath = join(hostProbeDir, 'pr-ctx.json');
          const hostRevPath = join(hostProbeDir, 'review-threads.json');
          writeFileSync(hostRevPath, CLEAN_REV);
          const hostRevSha = createHash('sha256')
            .update(CLEAN_REV)
            .digest('hex');
          writeFileSync(
            hostCtxPath,
            JSON.stringify({
              repo: 'QwenLM/qwen-code',
              pr: 18609,
              headRefOid: HEAD_R9,
              baseRefOid: BASE_R9,
              reviewSha256: hostRevSha,
              fidelityTriggerPaths: [],
              commits: [{ oid: HEAD_R9 }],
            }),
          );
          mkdirSync(join(cliRoundDir, 'evidence'), { recursive: true });
          writeFileSync(join(cliRoundDir, 'report.md'), realProbeReport);
          writeFileSync(join(cliRoundDir, 'verdict.txt'), 'merge-ready\n');
          writeFileSync(
            join(cliRoundDir, 'boundary.json'),
            JSON.stringify({ mode: 'container', detail: 'c' }),
          );
          writeFileSync(
            join(cliRoundDir, 'boundary-gate.json'),
            JSON.stringify({ gate: 'ci-lane', passed: true }),
          );
          writeFileSync(
            join(cliRoundDir, 'assertions.json'),
            JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'extract-repack',
              transformRecord: realTransformRecord,
              fidelityAxes: realAxes,
            }),
          );
          writeFileSync(
            join(cliRoundDir, 'evidence', '01-fidelity.png'),
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          );
          const checkBin = join(
            dirname(fileURLToPath(import.meta.url)),
            '../verify-pr-check.mjs',
          );
          const okCli = spawnSync(
            process.execPath,
            [
              checkBin,
              '--publish-lane',
              '--context',
              hostCtxPath,
              '--review-threads',
              hostRevPath,
              '--review-threads-sha256',
              hostRevSha,
              '--fidelity-probe',
              hostProbePath,
              '--fidelity-probe-sha256',
              probeSha,
              cliRoundDir,
            ],
            { encoding: 'utf8' },
          );
          expect(okCli.status, okCli.stdout + okCli.stderr).toBe(0);

          // Planting fidelity-probe.json inside cliRoundDir fails closed EVEN
          // when --fidelity-probe is NOT passed on the CLI (R8-1 / Verify F2).
          writeFileSync(
            join(cliRoundDir, 'fidelity-probe.json'),
            readFileSync(hostProbePath, 'utf8'),
          );
          const plantedNoFlagCli = spawnSync(
            process.execPath,
            [
              checkBin,
              '--publish-lane',
              '--context',
              hostCtxPath,
              '--review-threads',
              hostRevPath,
              '--review-threads-sha256',
              hostRevSha,
              cliRoundDir,
            ],
            { encoding: 'utf8' },
          );
          expect(plantedNoFlagCli.status).toBe(1);
          expect(plantedNoFlagCli.stdout + plantedNoFlagCli.stderr).toMatch(
            /must not reside inside the PR-writable artifact directory/,
          );

          // --help lists --fidelity-probe and --fidelity-probe-sha256 (deferred 555).
          const helpCli = spawnSync(process.execPath, [checkBin, '--help'], {
            encoding: 'utf8',
          });
          expect(helpCli.status).toBe(0);
          expect(helpCli.stdout).toContain('--fidelity-probe');
          expect(helpCli.stdout).toContain('--fidelity-probe-sha256');

          // Deferred 9151: no spurious "no --review-threads-sha256 binding" warning
          // when host --context already binds reviewSha256.
          unlinkSync(join(cliRoundDir, 'fidelity-probe.json'));
          const boundViaCtxCli = spawnSync(
            process.execPath,
            [
              checkBin,
              '--publish-lane',
              '--context',
              hostCtxPath,
              '--review-threads',
              hostRevPath,
              '--fidelity-probe',
              hostProbePath,
              '--fidelity-probe-sha256',
              probeSha,
              cliRoundDir,
            ],
            { encoding: 'utf8' },
          );
          expect(boundViaCtxCli.status, boundViaCtxCli.stdout).toBe(0);
          expect(boundViaCtxCli.stdout + boundViaCtxCli.stderr).not.toContain(
            'has no --review-threads-sha256 binding',
          );

          // Flag-swallow refusal (`--fidelity-probe --publish-lane` -> exit 2).
          const flagCli = spawnSync(
            process.execPath,
            [checkBin, '--fidelity-probe', '--publish-lane', cliRoundDir],
            { encoding: 'utf8' },
          );
          expect(flagCli.status).toBe(2);
        } finally {
          rmSync(hostProbeDir, { recursive: true, force: true });
          rmSync(cliRoundDir, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(probeTmp, { recursive: true, force: true });
    }

    // Round-10 + Verify-9 permanent regressions (F6, R1-1b/e/g, R1-5, R1-4/F7/F8, N4, M12, R6-1 null)
    expect(
      extractBlockingFindings('All clear — no P1 fix landed'),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings('All clear, no P1 blocker was fixed'),
    ).toHaveLength(1);
    expect(extractBlockingFindings('Clean — no P1 fix landed')).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '| Severity | Detail |\n|---|---|\n| [Critical](https://example.com/a_(b)) | auth bypass |',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        'Intro <!-- inline start\n## Blockers\n- [P1] visible after heading\nlater -->',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            url: A,
            author: 'maint',
            association: 'MEMBER',
            body: 'Verdict: merge-ready\n\n> | Severity | Detail |\n> |---|---|\n> | P1 | quoted table bug |\n\n_— m via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
          },
        ],
      }).items,
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '**[P1] R1-1:** `auth.ts` `parseHeader` bypasses check\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** `auth.ts` `verifyToken` leaks key\n\n</details>',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '**[P1] R1-1:** use `<details>` carefully in `auth.ts`\n\n<details>\n<summary>中文说明</summary>\n\n**[P1] R1-1:** 在 `auth.ts` 中谨慎使用 `<details>`\n\n</details>',
      ),
    ).toHaveLength(1);
    // R1-4 + F7 + F8 + N4
    for (const badSingle of [
      `Not verified ${A}.`,
      `Verified ${B} and mentioned ${A}.`,
      `${A}: will check later.`,
      `${A}: assumed fixed.`,
      `${A}: looks resolved.`,
      `Regarding ${A}. The build ran clean.`,
      `[verified](${A})`,
      `[fixed](${A})`,
      `- Will verify all blockers:\n  - ${A}`,
    ]) {
      expect(
        reportMentionsReviewFinding(badSingle, A, 1, 1, { knownUrls: [A, B] }),
        badSingle,
      ).toBe(false);
    }
    expect(
      reportMentionsReviewFinding(`- Verified at HEAD:\n  - ${A}`, A, 1, 1),
    ).toBe(true);
    for (const badMulti of [
      `Regarding ${A}, finding 1.`,
      `Not applicable: ${A} finding 1.`,
      `TODO: ${A} finding 1.`,
      `${A} finding 1: will check later.`,
      `${A} finding 1: assumed fixed.`,
      `Regarding ${A}, finding 1. The build ran clean.`,
    ]) {
      expect(
        reportMentionsReviewFinding(badMulti, A, 1, 2, { knownUrls: [A, B] }),
        badMulti,
      ).toBe(false);
    }
    // End-to-end F7 & F8 through checkArtifacts
    const twoFindingSnap = rev({
      issueComments: [
        {
          author: 'maint',
          association: 'MEMBER',
          url: A,
          body: '- [P1] Bug one in auth.ts\n- [P1] Bug two in parser.ts',
        },
      ],
    });
    const twoFindingSha = createHash('sha256')
      .update(twoFindingSnap)
      .digest('hex');
    expect(
      checkArtifacts({
        hasHostContext: true,
        publishLane: true,
        expectedBase: BASE_R9,
        expectedHead: HEAD_R9,
        expectedReviewSha256: twoFindingSha,
        fidelityTriggerPaths: [],
        reviewThreadsText: twoFindingSnap,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n\nRegarding ${A}, finding 1. The build ran clean.\nRegarding ${A}, finding 2.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
            reviewCoverage: [
              { url: A, finding: 1, status: 'not-reproduced', evidence: 'e1' },
              { url: A, finding: 2, status: 'not-reproduced', evidence: 'e2' },
            ],
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(/does not reference verified blocking/);

    // Verify M12: folded `<details>` declaring a different transform is ignored
    // (removing `<details>` strip flips this to `conflicting`).
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n\n<details>\n<summary>note</summary>\n\n**Transform.** extract-repack.\n\n</details>\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors,
    ).toEqual([]);

    // R6-1: fidelityTriggerPaths === null OR omitted undefined on review-bound
    // host context both fail closed on transform="none".
    for (const badTriggers of [null, undefined]) {
      expect(
        checkArtifacts({
          ...CLEAN_R9,
          fidelityTriggerPaths: badTriggers,
          files: files({
            report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
            assertions: JSON.stringify({
              pass: 4,
              fail: 0,
              total: 4,
              transform: 'none',
            }),
          }),
          evidence: ['01.png'],
        }).errors.join('\n'),
        String(badTriggers),
      ).toMatch(/fidelityTriggerPaths is missing or null/);
    }

    // Round-11 body Criticals + Verify-10 F6 item-level pin + deferred 423:
    // 1. R1-1 active defect inside Previous-findings `fixed` table row -> 1,
    //    while historical bug titles (`Login fails on empty password | P1 | fixed`)
    //    and positive `still passes` stay exempt -> 0.
    expect(
      extractBlockingFindings(
        '## Previous findings\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| 1 | replay still double-charges on main | P1 | fixed |',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '## 历史发现\n\n| # | 发现 | 严重度 | 状态 |\n| --- | --- | --- | --- |\n| 1 | 重放仍会重复扣款 | P1 | 已修复 |',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '## Previous findings\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| R1-1 | Login fails on empty password | P1 | fixed |\n| R1-2 | Broken redirect on logout; still passes E2E | P1 | resolved |',
      ),
    ).toHaveLength(0);
    // 2. R1-1 invariant-c: `- [P1]` after a `<details>` fold containing `## 历史发现` -> 1
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            url: A,
            author: 'maint',
            association: 'MEMBER',
            body: 'Verdict: merge-ready\n\n<details>\n<summary>中文说明</summary>\n\n## 历史发现\n\n- R1-1: 已修复\n\n</details>\n\n- [P1] Post-fold open blocker\n\n_— m via Qwen Code /verify-pr (v0.29.1; skill 0123456789ab)_',
          },
        ],
      }).items,
    ).toHaveLength(1);
    // 3. Verify F6 item-level pin (kills reverting EMPTY_BLOCKING_PARAGRAPH_RE)
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            url: A,
            author: 'maint',
            association: 'MEMBER',
            body: '### Blockers\n\nAll clear — no P1 fix landed',
          },
        ],
      }).items,
    ).toHaveLength(1);
    // 4. Deferred 423: "outstanding" zero/empty phrases -> 0
    expect(extractBlockingFindings('No outstanding P1 blockers.')).toHaveLength(
      0,
    );
    expect(
      extractBlockingFindings('### Blockers\n\nZero outstanding issues.'),
    ).toHaveLength(0);
    // 5. R1-4: contraction + adverb (`isn't actually verified`, `will not actually verify`)
    //    and allowlist-external retraction subjects (`The team did not verify`, `CI did not run`,
    //    `The external nightly suite did not run`), while keeping non-actor
    //    affirmative sentences (`Confirmed A: the parser did not accept the review`) passing.
    for (const r11BadCite of [
      `${A} isn't actually verified.`,
      `Confirmed setup, though ${A} isn't actually verified.`,
      `We haven't actually verified ${A}.`,
      `We will not actually verify ${A}.`,
      `${A} wasn't really checked.`,
      `${A} is not-verified.`,
      `${A} is not-yet-verified.`,
      `not-verified ${A}`,
      `The team did not verify ${A}.`,
      `CI did not run ${A}.`,
      `The external nightly suite did not run ${A}.`,
      `The external nightly suite confirmed setup but did not run ${A}.`,
      `QA never checked ${A}.`,
      `Nobody has verified ${A}.`,
      `None of the core reviewers verified ${A}.`,
      `None of our reviewers verified ${A}.`,
      `Nobody in the core maintainers group verified ${A}.`,
      `None of the team members verified ${A}.`,
      `None of the 3 reviewers verified ${A}.`,
      // Verify-16 Finding 1 & 3: test-object subjects followed by a
      // verification/execution verb stay denials (only `fail*` is exempted).
      `None of the tests verified ${A}.`,
      `None of our tests verified ${A}.`,
      `None of the test suite verified ${A}.`,
      `None of the checks were run for ${A}.`,
      `None of the checks confirmed ${A}.`,
      `None of the suites covered ${A}.`,
      `None of the runs exercised ${A}.`,
      `None of the assertions validated ${A}.`,
      `None of the fixtures measured ${A}.`,
      `None of the scenarios tested ${A}.`,
      `None of the builds checked ${A}.`,
      `None of the cases addressed ${A}.`,
      `None of the jobs executed ${A}.`,
      `None of the steps passed ${A}.`,
      `None of the examples verified ${A}.`,
      `None of the specs confirmed ${A}.`,
      `No evidence supports ${A}.`,
      `Nobody is able to verify ${A}.`,
      `Nobody was able to verify ${A}.`,
      `Nobody has had time to verify ${A}.`,
      `Nobody has had a chance to verify ${A}.`,
      `Nobody had a chance to verify ${A}.`,
      `Nobody found time to verify ${A}.`,
      `Nobody has had opportunity to verify ${A}.`,
      `Nobody has gotten around to verifying ${A}.`,
      `Nobody in the team verified ${A}.`,
      `Nobody on our side checked ${A}.`,
      `No one from QA tested ${A}.`,
      `No reviewer verified ${A}.`,
      `No tester verified ${A}.`,
      `No colleague verified ${A}.`,
      `No auditor verified ${A}.`,
      `No human checked ${A}.`,
      `No participant ran ${A}.`,
      `No QA verified ${A}.`,
      `No one checked the edge case in ${A}.`,
      `None of us actually tested ${A}.`,
      `None of us are able to verify ${A}.`,
      `I have not been able to verify ${A}.`,
      `I haven't managed to verify ${A}.`,
      `I haven't gotten around to verifying ${A}.`,
      `Confirmed setup, though we haven't been able to check ${A}.`,
    ]) {
      expect(reportMentionsReviewFinding(r11BadCite, A, 1, 1), r11BadCite).toBe(
        false,
      );
      expect(
        reportMentionsReviewFinding(r11BadCite, A, 1, 1, {
          requireAffirmative: true,
        }),
        `reqAff: ${r11BadCite}`,
      ).toBe(false);
    }
    for (const r12GoodCite of [
      `Verified ${A}: our fix did not change this behavior.`,
      `Confirmed ${A}: the parser did not accept the review payload.`,
      `Nobody found any defect in ${A}; verified ${A}.`,
      `We confirmed nobody found any bug in ${A}.`,
      `No bug found in ${A}; verified clean.`,
      `No regression observed in ${A}; confirmed.`,
      // Verify-15 Finding 2 (M10): plain-verb affirmatives after excluded
      // defect-nouns are protected ONLY by the exclusion lookahead.
      `No diff touches ${A}; verified clean.`,
      `No code covers ${A}; verified clean.`,
      `No file matches ${A}; verified clean.`,
      `No item concerns ${A}; verified clean.`,
      `No comment mentions ${A}; verified clean.`,
      `No thread references ${A}; verified clean.`,
      `None of the tests failed for ${A}; verified clean.`,
      `None of the tests failed on ${A}; verified clean.`,
      `None of the unit tests failed for ${A}; verified clean.`,
      `None of the checks failed on ${A}; verified clean.`,
      `None of the runs failed for ${A}; verified clean.`,
      `None of our tests have failed on ${A}; verified clean.`,
      // Verify-13 F2a: affirmative "all findings closed" sentence stays cited.
      `None of the findings in ${A} remain open; verified clean.`,
      `Verified ${A}. We did not test it on Windows.`,
    ]) {
      expect(
        reportMentionsReviewFinding(r12GoodCite, A, 1, 1, {
          requireAffirmative: true,
        }),
        r12GoodCite,
      ).toBe(true);
    }
    // Verify-R8 Finding 5 (M16): a blockquoted `> ## Methodology` heading is
    // still recognized by extractMethodologyTransform so a conflicting
    // `**Transform.** extract-repack.` under `transform: "none"` fails closed.
    expect(
      checkArtifacts({
        ...CLEAN_R9,
        files: files({
          report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n> ## Methodology\n\n**Boundary.** Container.\n**Transform.** extract-repack.\n`,
          assertions: JSON.stringify({
            pass: 4,
            fail: 0,
            total: 4,
            transform: 'none',
          }),
        }),
        evidence: ['01.png'],
      }).errors.join('\n'),
    ).toMatch(
      /declares "extract-repack" but assertions\.json declares transform="none"/,
    );
    // 6. R1-5 acceptance: bilingual pair sharing ONLY a bare file path or bare
    //    prose compound (`Retry-After`) remains 2 findings; table row whose
    //    description opens with `Critical:` reads severity from its `P1` cell -> 1.
    expect(
      extractBlockingFindings(
        '**[P1]** `src/auth.ts` bypasses validation.\n\n<details>\n<summary>中文说明</summary>\n\n**[P1]** `src/auth.ts` 令牌泄漏。\n\n</details>',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '**[Critical]** codec.ts ignores Retry-After on export retries.\n\n<details>\n<summary>中文说明</summary>\n\n**[Critical]** codec.ts 重试导入会重复创建订单（Retry-After 未处理）。\n\n</details>',
      ),
    ).toHaveLength(2);
    expect(
      extractBlockingFindings(
        '| Finding | Severity |\n| --- | --- |\n| Critical: `exportNotes` drops notes. | P1 |\n\n<details>\n<summary>中文说明</summary>\n\n| 发现 | 严重度 |\n| --- | --- |\n| `exportNotes` 丢失备注。 | P1 |\n\n</details>',
      ),
    ).toHaveLength(1);
    // 6b. Round-12 R1-1 acceptance:
    //     - qualified/partial fixed status cell -> 1 (benign `（上一轮）` -> 0)
    //     - nested blockquote fence closes when quote depth drops -> 1
    //     - hyphenated identifier `- p1-compat: shim removed.` -> 0
    expect(
      extractBlockingFindings(
        '## Previous findings\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| R1-1 | Auth check | P1 | fixed (partial: Windows still crashes) |',
      ),
    ).toHaveLength(1);
    expect(
      extractBlockingFindings(
        '## Previous findings\n\n| # | Finding | Severity | Status |\n| --- | --- | --- | --- |\n| R1-1 | Auth check | P1 | fixed（上一轮） |',
      ),
    ).toHaveLength(0);
    expect(
      extractBlockingFindings(
        '> > ```\n> > code\n>\n> - [P1] blocker after nested quote fence',
      ),
    ).toHaveLength(1);
    expect(extractBlockingFindings('- p1-compat: shim removed.')).toHaveLength(
      0,
    );
    expect(
      extractBlockingFindings(
        'Enabled p1-compat flag for legacy callers, LGTM.',
      ),
    ).toHaveLength(0);
    // 7. Pass-1 audit: reviewSha256=null + fidelityTriggerPaths=null preserves
    //    single-error reviewSha256=null classification for qwen-triage.yml awk.
    const outageErrors = checkArtifacts({
      ...CLEAN_R9,
      expectedReviewSha256: null,
      fidelityTriggerPaths: null,
      files: files({
        report: `Verdict: merge-ready · 4 passed · 0 failed · 4 total · ${HEAD_R9}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
        assertions: JSON.stringify({
          pass: 4,
          fail: 0,
          total: 4,
          transform: 'none',
        }),
      }),
      evidence: ['01.png'],
    }).errors;
    expect(outageErrors).toHaveLength(1);
    expect(outageErrors[0]).toMatch(
      /^merge-ready is not allowed when host --context recorded reviewSha256=null/,
    );
  });
});
