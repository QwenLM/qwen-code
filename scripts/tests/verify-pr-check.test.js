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
  FIDELITY_AXES,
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
  extractBlockingReviewItems,
  hasBlockingSeverityTag,
  isFilesystemRoot,
  reportMentionsReviewUrl,
} from '../../scripts/verify-pr-check.mjs';
import {
  hasBlockingLabel,
  lineMap,
  stripComments,
} from '../lib/verify-pr-markdown.mjs';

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
    ).toMatch(
      /mode must be one of container \| bwrap \| microvm \| vm \| waived/,
    );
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

describe('container uid=0 gate, transform/fidelityTriggerPaths, five-axis probe, and pure structural reviewCoverage', () => {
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
        '## Evidence',
        '',
        'Verified against base.',
        '',
      ].join('\n'),
      verdict: 'merge-ready\n',
      assertions: JSON.stringify({
        pass: 3,
        fail: 0,
        total: 3,
        transform: 'none',
      }),
      boundary: JSON.stringify({
        mode: 'container',
        detail: 'docker --network none node:22-bookworm',
      }),
      boundaryGate: JSON.stringify({
        gate: 'require-isolation',
        passed: true,
        at: '2026-11-28T00:00:00.000Z',
        signals: ['container=docker', '/.dockerenv'],
        observed: ['/.dockerenv'],
        credentialFree: true,
        uid: 1000,
        nonceSha256: NONCE_SHA256,
      }),
      containerNonceLog: `container-nonce: ${NONCE}\n`,
      ...overrides,
    };
  }

  function makeReviewSnap(overrides = {}) {
    return JSON.stringify({
      threads: [],
      changeRequests: [],
      reviewCount: 0,
      reviewBodies: [],
      issueCommentCount: 0,
      issueComments: [],
      ...overrides,
    });
  }

  function makeSyntheticProbe({
    headRefOid = HEAD_OID,
    uid = 1000,
    sourceRealpath = '/tmp/src-tree',
    targetRealpath = '/tmp/dst-tree',
    axesOverrides = {},
    tamperManifest = false,
  } = {}) {
    const shaA = 'a'.repeat(64);
    const axes = {
      'file-type': {
        passed: true,
        mismatches: 0,
        logicalBytes: 4096,
        nonRegularTypesObserved: ['dangling-symlink', 'fifo', 'symlink'],
        fifoSupported: true,
        missingRequiredTypes: [],
        ...axesOverrides['file-type'],
      },
      'inode-topology': {
        passed: true,
        mismatches: 0,
        logicalBytes: 4096,
        hardlinkGroupsExpected: 1,
        hardlinkGroupsPreserved: 1,
        hardlinkGroupsUnexpected: 0,
        ...axesOverrides['inode-topology'],
      },
      metadata: {
        passed: true,
        mismatches: 0,
        logicalBytes: 4096,
        xattrsSupported: true,
        xattrsObservedCount: 1,
        ...axesOverrides.metadata,
      },
      content: {
        passed: true,
        mismatches: 0,
        logicalBytes: 4096,
        filesChecked: 2,
        sha256Before: shaA,
        sha256After: shaA,
        ...axesOverrides.content,
      },
      'sparse-layout': {
        passed: true,
        mismatches: 0,
        logicalBytes: 1048576,
        allocatedBytes: 4096,
        sparseFilesChecked: 1,
        ...axesOverrides['sparse-layout'],
      },
    };
    const canonicalPayload = {
      schema: FIDELITY_PROBE_SCHEMA,
      headRefOid,
      uid,
      sourceRealpath,
      targetRealpath,
      axes,
    };
    const manifestSha256 = tamperManifest
      ? '0'.repeat(64)
      : createHash('sha256')
          .update(JSON.stringify(canonicalPayload), 'utf8')
          .digest('hex');
    const probe = { ...canonicalPayload, manifestSha256 };
    const fidelityAxes = FIDELITY_AXES.map((axis) =>
      axis === 'sparse-layout'
        ? {
            axis,
            measured: true,
            logicalBytes: axes[axis].logicalBytes,
            sparse: true,
            sparseBytes: axes[axis].allocatedBytes,
            measuredAt: headRefOid,
          }
        : {
            axis,
            measured: true,
            logicalBytes: axes[axis].logicalBytes,
            measuredAt: headRefOid,
          },
    );
    return {
      probe,
      probeText: JSON.stringify(probe, null, 2),
      fidelityAxes,
      transformRecord: {
        sourcePath: sourceRealpath,
        targetPath: targetRealpath,
      },
      manifestPrefix: manifestSha256.slice(0, 12),
    };
  }

  function makeTransformFiles(
    transformKind,
    probeBundle,
    { assertionsOverrides = {}, reportExtra = '', boundaryGateUid = 1000 } = {},
  ) {
    return makePassingFiles({
      report: [
        `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
        '',
        '## Methodology',
        '',
        '**Boundary.** Ran inside a detached container.',
        `**Transform.** ${transformKind}.`,
        '',
        '## Evidence',
        '',
        `Host fidelity probe manifest ${probeBundle.manifestPrefix} verified all five axes.`,
        reportExtra,
      ].join('\n'),
      assertions: JSON.stringify({
        pass: 5,
        fail: 0,
        total: 5,
        transform: transformKind,
        transformRecord: probeBundle.transformRecord,
        fidelityAxesHead: HEAD_OID,
        fidelityAxes: probeBundle.fidelityAxes,
        ...assertionsOverrides,
      }),
      boundaryGate: JSON.stringify({
        gate: 'require-isolation',
        passed: true,
        at: '2026-11-28T00:00:00.000Z',
        signals: ['container=docker', '/.dockerenv'],
        observed: ['/.dockerenv'],
        credentialFree: true,
        uid: boundaryGateUid,
        nonceSha256: NONCE_SHA256,
      }),
    });
  }

  describe('container boundary-gate.json uid=0 and root-only mutual exclusion', () => {
    it('passes cleanly for non-root uid=1000 with zero uid warning', () => {
      const res = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(res.errors).toEqual([]);
      expect(res.warnings.join('\n')).not.toMatch(/uid=0/);
    });

    it('blocks merge-ready on uid=0 without notCovered metadata root-only disclosure and warns on non-merge-ready', () => {
      const gate0 = JSON.stringify({
        gate: 'require-isolation',
        passed: true,
        at: '2026-11-28T00:00:00.000Z',
        signals: ['container=docker', '/.dockerenv'],
        observed: ['/.dockerenv'],
        credentialFree: true,
        uid: 0,
        nonceSha256: NONCE_SHA256,
      });

      const blocked = checkArtifacts({
        files: makePassingFiles({ boundaryGate: gate0 }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(blocked.warnings.join('\n')).toMatch(/uid=0 \(root\)/);
      expect(blocked.errors.join('\n')).toMatch(
        /merge-ready with boundary-gate\.json uid=0 requires \{ kind: "root-only", axis: "metadata", detail \}/,
      );

      // Rejects content / sparse-layout / missing metadata / blank detail.
      const badAxes = checkArtifacts({
        files: makePassingFiles({
          boundaryGate: gate0,
          assertions: JSON.stringify({
            pass: 3,
            fail: 0,
            total: 3,
            transform: 'none',
            notCovered: [
              { kind: 'root-only', axis: 'content', detail: 'bad axis' },
              { kind: 'root-only', axis: 'file-type', detail: '   ' },
            ],
          }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(badAxes.errors.join('\n')).toMatch(
        /root-only entry for axis "content" is invalid/,
      );
      expect(badAxes.errors.join('\n')).toMatch(
        /root-only entry for axis "file-type" is invalid/,
      );
      expect(badAxes.errors.join('\n')).toMatch(
        /requires \{ kind: "root-only", axis: "metadata", detail \}/,
      );

      // Passes once metadata root-only is disclosed.
      const disclosed = checkArtifacts({
        files: makePassingFiles({
          boundaryGate: gate0,
          assertions: JSON.stringify({
            pass: 3,
            fail: 0,
            total: 3,
            transform: 'none',
            notCovered: [
              {
                kind: 'root-only',
                axis: 'metadata',
                detail:
                  'container ran as uid=0; non-root chown warnings skipped',
              },
            ],
          }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(disclosed.errors).toEqual([]);
      expect(disclosed.warnings.join('\n')).toMatch(/uid=0 \(root\)/);

      // Non-merge-ready warns without blocking.
      const nonMr = checkArtifacts({
        files: makePassingFiles({
          boundaryGate: gate0,
          verdict: 'findings\n',
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: findings**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
          ].join('\n'),
          assertions: JSON.stringify({
            pass: 2,
            fail: 1,
            total: 3,
            failures: [{ id: 'f1', attribution: 'pr', detail: 'bug' }],
          }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
      });
      expect(nonMr.errors).toEqual([]);
      expect(nonMr.warnings.join('\n')).toMatch(/uid=0 \(root\)/);
    });

    it('rejects contradicting fidelityAxes measured:true and notCovered kind:"root-only" on any uid', () => {
      const bundle = makeSyntheticProbe({ uid: 1000 });
      const res = checkArtifacts({
        files: makeTransformFiles('extract-repack', bundle, {
          assertionsOverrides: {
            notCovered: [
              {
                kind: 'root-only',
                axis: 'metadata',
                detail: 'contradicts measured:true',
              },
            ],
          },
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: bundle.probeText,
      });
      expect(res.errors.join('\n')).toMatch(
        /contradicts itself: axis "metadata" cannot be both measured:true in fidelityAxes and disclosed as kind:"root-only"/,
      );
    });
  });

  describe('transform declaration and host fidelityTriggerPaths gate', () => {
    it('requires matching assertions.json transform and visible report.md **Transform.** line under merge-ready', () => {
      const missingJson = checkArtifacts({
        files: makePassingFiles({
          assertions: JSON.stringify({ pass: 3, fail: 0, total: 3 }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(missingJson.errors.join('\n')).toMatch(
        /merge-ready requires assertions\.json transform/,
      );

      const missingReport = checkArtifacts({
        files: makePassingFiles({
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '<details><summary>note</summary>**Transform.** none.</details>',
            '```md',
            '**Transform.** none.',
            '```',
          ].join('\n'),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(missingReport.errors.join('\n')).toMatch(
        /report\.md Methodology must include a \*\*Transform\.\*\* line/,
      );

      // Review R14-2: a table-of-contents entry is not a Methodology section, so
      // a Transform declaration parked below it must not satisfy the gate.
      const tocOnlyReport = checkArtifacts({
        files: makePassingFiles({
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Contents',
            '1. Summary',
            '2. Methodology',
            '3. Results',
            '',
            '**Transform.** none',
            '',
            '## Results',
          ].join('\n'),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(tocOnlyReport.errors.join('\n')).toMatch(
        /report\.md Methodology must include a \*\*Transform\.\*\* line/,
      );

      // A bare-list Methodology whose next line IS the Boundary declaration
      // still opens a real section.
      const bareListMethodology = checkArtifacts({
        files: makePassingFiles({
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '2. Methodology',
            '**Boundary.** Ran inside a detached container.',
            '**Transform.** none.',
          ].join('\n'),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(bareListMethodology.errors.join('\n')).not.toMatch(
        /report\.md Methodology must include a \*\*Transform\.\*\* line/,
      );

      // A single-character Setext underline is a real heading: markdown-it and
      // marked both render `Methodology` underlined by one `-` as <h2> and by
      // one `=` as <h1>. Requiring two or more characters missed the opening.
      for (const underline of ['-', '=']) {
        const singleCharSetext = checkArtifacts({
          files: makePassingFiles({
            report: [
              `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
              '',
              'Methodology',
              underline,
              '',
              '**Boundary.** Ran inside a detached container.',
              '**Transform.** none.',
            ].join('\n'),
          }),
          expectedBase: BASE_OID,
          expectedHead: HEAD_OID,
          coordinates: COORDS,
          fidelityTriggerPaths: [],
        });
        expect(singleCharSetext.errors.join('\n')).not.toMatch(
          /report\.md Methodology must include a \*\*Transform\.\*\* line/,
        );
      }

      // Review R1-4 (round 15): a fold opened ABOVE the heading hides the whole
      // Methodology on GitHub, so the declaration inside it must not satisfy
      // the gate. The fold depth is seeded from the document prefix.
      const foldAboveHeading = checkArtifacts({
        files: makePassingFiles({
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '<details><summary>logs</summary>',
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '**Transform.** none.',
            '',
            '</details>',
          ].join('\n'),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(foldAboveHeading.errors.join('\n')).toMatch(
        /report\.md Methodology must include a \*\*Transform\.\*\* line/,
      );

      // The Transform value regex listed `\*\*` alongside `[*_]`, an ambiguous
      // alternation that partitioned an emphasis run exponentially: a 40-star
      // value with a failing tail hung the checker. The comment scanner also
      // counted the escape run at every character, making a long backslash run
      // quadratic. Both must answer promptly.
      for (const value of ['*'.repeat(40) + '!', '\\'.repeat(100000)]) {
        const emphasisStarted = Date.now();
        const emphasisRun = checkArtifacts({
          files: makePassingFiles({
            report: [
              `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
              '',
              '## Methodology',
              '',
              '**Boundary.** Ran inside a detached container.',
              `**Transform.** ${value}`,
            ].join('\n'),
          }),
          expectedBase: BASE_OID,
          expectedHead: HEAD_OID,
          coordinates: COORDS,
          fidelityTriggerPaths: [],
        });
        expect(Array.isArray(emphasisRun.errors)).toBe(true);
        expect(Date.now() - emphasisStarted).toBeLessThan(4000);
      }

      const conflicting = checkArtifacts({
        files: makePassingFiles({
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '**Transform.** none. **Transform.** extract-repack.',
          ].join('\n'),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(conflicting.errors.join('\n')).toMatch(
        /conflicting \*\*Transform\.\*\* declarations/,
      );

      const mismatch = checkArtifacts({
        files: makePassingFiles({
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '**Transform.** extract-repack.',
          ].join('\n'),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(mismatch.errors.join('\n')).toMatch(
        /report\.md \*\*Transform\.\*\* declares "extract-repack" but assertions\.json declares transform="none"/,
      );
    });

    it('fails closed on transform="none" when fidelityTriggerPaths is non-empty, null, or omitted on a review-bound context, while preserving single-error reviewSha256=null routing', () => {
      const triggered = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: ['scripts/build-rootfs-image.sh'],
      });
      expect(triggered.errors.join('\n')).toMatch(
        /host --context recorded extract-repack \/ image-derivation diff paths \(scripts\/build-rootfs-image\.sh\)/,
      );

      const nullPaths = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: EMPTY_REVIEW_SHA256,
        reviewThreadsText: EMPTY_REVIEW_TEXT,
        fidelityTriggerPaths: null,
      });
      expect(nullPaths.errors.join('\n')).toMatch(
        /fidelityTriggerPaths is missing or null/,
      );

      const omittedOnReviewBound = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: EMPTY_REVIEW_SHA256,
        reviewThreadsText: EMPTY_REVIEW_TEXT,
        fidelityTriggerPaths: undefined,
      });
      expect(omittedOnReviewBound.errors.join('\n')).toMatch(
        /fidelityTriggerPaths is missing or null/,
      );

      // When expectedReviewSha256 is null, only the reviewSha256=null refusal fires
      // (preserving CI awk single-error classification for failed review fetch).
      const reviewFetchFailed = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: null,
        fidelityTriggerPaths: null,
      });
      expect(reviewFetchFailed.errors).toHaveLength(1);
      expect(reviewFetchFailed.errors[0]).toMatch(
        /^merge-ready is not allowed when host --context recorded reviewSha256=null/,
      );

      const extraAxes = checkArtifacts({
        files: makePassingFiles({
          assertions: JSON.stringify({
            pass: 3,
            fail: 0,
            total: 3,
            transform: 'none',
            fidelityAxes: [
              { axis: 'content', measured: true, logicalBytes: 128 },
            ],
          }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(extraAxes.errors.join('\n')).toMatch(
        /declares transform="none", but also carries non-empty fidelityAxes/,
      );
    });
  });

  describe('five-axis fidelity probe binding (real Linux trees and CLI)', () => {
    it('accepts valid extract-repack and full-differential-oracle rounds bound to a host probe, and rejects every tampering vector', () => {
      for (const kind of ['extract-repack', 'full-differential-oracle']) {
        const bundle = makeSyntheticProbe();
        const ok = checkArtifacts({
          files: makeTransformFiles(kind, bundle),
          expectedBase: BASE_OID,
          expectedHead: HEAD_OID,
          coordinates: COORDS,
          fidelityTriggerPaths: ['scripts/repack-rootfs.mjs'],
          fidelityProbeText: bundle.probeText,
        });
        expect(ok.errors, kind).toEqual([]);
      }

      // Missing probe & missing transformRecord fail closed.
      const b0 = makeSyntheticProbe();
      const noProbe = checkArtifacts({
        files: makeTransformFiles('extract-repack', b0, {
          assertionsOverrides: { transformRecord: undefined },
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
      });
      expect(noProbe.errors.join('\n')).toMatch(
        /requires assertions\.json transformRecord/,
      );
      expect(noProbe.errors.join('\n')).toMatch(
        /requires a host-bound --fidelity-probe/,
      );

      // Tampered manifestSha256 fails closed.
      const tampered = makeSyntheticProbe({ tamperManifest: true });
      const resTamper = checkArtifacts({
        files: makeTransformFiles('extract-repack', tampered),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: tampered.probeText,
      });
      expect(resTamper.errors.join('\n')).toMatch(
        /manifestSha256 does not match its payload/,
      );

      // Review R13-2: JSON.parse('null') succeeds, so a null parse sentinel used
      // to skip the whole probe block and let round-written fidelityAxes rows
      // certify all five axes with no measurement artifact at all.
      for (const [probeText, expected] of [
        ['null', /fidelity-probe\.json schema must be/],
        ['[]', /fidelity-probe\.json schema must be/],
        ['{}', /fidelity-probe\.json schema must be/],
        ['not json', /fidelity-probe\.json is not valid JSON/],
      ]) {
        const res = checkArtifacts({
          files: makeTransformFiles('extract-repack', b0),
          expectedBase: BASE_OID,
          expectedHead: HEAD_OID,
          coordinates: COORDS,
          fidelityProbeText: probeText,
        });
        expect(res.errors.join('\n'), probeText).toMatch(expected);
      }

      // Manifest prefix hidden inside HTML comment does not bind visible report.md.
      const hiddenManifest = checkArtifacts({
        files: {
          ...makeTransformFiles('extract-repack', b0),
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '**Transform.** extract-repack.',
            '',
            `<!-- ${b0.manifestPrefix} -->`,
          ].join('\n'),
        },
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: b0.probeText,
      });
      expect(hiddenManifest.errors.join('\n')).toMatch(
        /report\.md must cite the host fidelity probe manifestSha256 prefix/,
      );

      // Review R1-4 (round 14): an UNCLOSED comment hides its tail on GitHub, so
      // a paired-tag regex alone let the only citation bind while invisible.
      const unclosedManifest = checkArtifacts({
        files: {
          ...makeTransformFiles('extract-repack', b0),
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '**Transform.** extract-repack.',
            '<!--',
            `probe manifest ${b0.manifestPrefix}`,
            '',
          ].join('\n'),
        },
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: b0.probeText,
      });
      expect(unclosedManifest.errors.join('\n')).toMatch(
        /report\.md must cite the host fidelity probe manifestSha256 prefix/,
      );

      // A backticked opener is literal text and must not truncate the report.
      const literalOpener = checkArtifacts({
        files: {
          ...makeTransformFiles('extract-repack', b0),
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '**Transform.** extract-repack.',
            'The marker `<!--` is literal here.',
            `probe manifest ${b0.manifestPrefix}`,
          ].join('\n'),
        },
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: b0.probeText,
      });
      expect(literalOpener.errors.join('\n')).not.toMatch(
        /report\.md must cite the host fidelity probe manifestSha256 prefix/,
      );

      // An opener inside a fenced example is literal text and must not truncate
      // the citation after the fence. A backslash-escaped backtick is literal
      // text too, so the `<!--` after it sits mid-sentence: CommonMark treats it
      // as text (markdown-it renders the tail), and only a block-start opener
      // hides what follows.
      for (const [marker, hidesTail] of [
        ['```\n<!--\n```', false],
        ['\\`<!--\\`', false],
      ]) {
        const openerCase = checkArtifacts({
          files: {
            ...makeTransformFiles('extract-repack', b0),
            report: [
              `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
              '',
              '## Methodology',
              '',
              '**Boundary.** Ran inside a detached container.',
              '**Transform.** extract-repack.',
              marker,
              `probe manifest ${b0.manifestPrefix}`,
            ].join('\n'),
          },
          expectedBase: BASE_OID,
          expectedHead: HEAD_OID,
          coordinates: COORDS,
          fidelityProbeText: b0.probeText,
        });
        const citation = openerCase.errors.join('\n');
        if (hidesTail) {
          expect(citation, marker).toMatch(
            /report\.md must cite the host fidelity probe manifestSha256 prefix/,
          );
        } else {
          expect(citation, marker).not.toMatch(
            /report\.md must cite the host fidelity probe manifestSha256 prefix/,
          );
        }
      }

      // Overlapping source/target or mismatched transformRecord paths fail closed.
      const selfCompare = makeSyntheticProbe({
        sourceRealpath: '/tmp/same',
        targetRealpath: '/tmp/same/sub',
      });
      const resSelf = checkArtifacts({
        files: makeTransformFiles('extract-repack', selfCompare),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: selfCompare.probeText,
      });
      expect(resSelf.errors.join('\n')).toMatch(
        /must be distinct non-overlapping directories/,
      );

      const pathMismatch = checkArtifacts({
        files: makeTransformFiles('extract-repack', b0, {
          assertionsOverrides: {
            transformRecord: {
              sourcePath: '/tmp/other-src',
              targetPath: '/tmp/other-dst',
            },
          },
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: b0.probeText,
      });
      expect(pathMismatch.errors.join('\n')).toMatch(
        /do not match assertions\.json transformRecord/,
      );

      // Probe uid=0 refuses metadata axis certification.
      const rootProbe = makeSyntheticProbe({ uid: 0 });
      const resRootProbe = checkArtifacts({
        files: makeTransformFiles('extract-repack', rootProbe, {
          boundaryGateUid: 1000,
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: rootProbe.probeText,
      });
      expect(resRootProbe.errors.join('\n')).toMatch(
        /disagrees with boundary-gate\.json uid/,
      );
      expect(resRootProbe.errors.join('\n')).toMatch(
        /probe ran as uid=0 \(root\)/,
      );

      // Missing xattrs, missing fifo, broken hardlink, bad sha, vacuous sparse, head mismatch, duplicate/unknown axis.
      const badAxesProbe = makeSyntheticProbe({
        headRefOid: 'c'.repeat(40),
        axesOverrides: {
          'file-type': {
            nonRegularTypesObserved: ['symlink'],
            fifoSupported: true,
          },
          'inode-topology': {
            hardlinkGroupsExpected: 1,
            hardlinkGroupsPreserved: 0,
          },
          metadata: { xattrsSupported: false, xattrsObservedCount: 0 },
          content: { sha256After: 'f'.repeat(64) },
          'sparse-layout': { logicalBytes: 4096, allocatedBytes: 4096 },
        },
      });
      const resBadAxes = checkArtifacts({
        files: makeTransformFiles('extract-repack', badAxesProbe, {
          assertionsOverrides: {
            fidelityAxesHead: HEAD_OID,
            fidelityAxes: badAxesProbe.fidelityAxes.map((row) => ({
              ...row,
              measuredAt: HEAD_OID,
            })),
          },
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: badAxesProbe.probeText,
      });
      const joined = resBadAxes.errors.join('\n');
      expect(joined).toMatch(/headRefOid .* does not match verified head/);
      expect(joined).toMatch(/binding failed for axis "file-type"/);
      expect(joined).toMatch(/binding failed for axis "inode-topology"/);
      expect(joined).toMatch(
        /binding failed for axis "metadata".*extended attributes/,
      );
      expect(joined).toMatch(/binding failed for axis "content"/);
      expect(joined).toMatch(/binding failed for axis "sparse-layout"/);

      const dupUnknown = checkArtifacts({
        files: makeTransformFiles('extract-repack', b0, {
          assertionsOverrides: {
            fidelityAxes: [
              ...b0.fidelityAxes,
              {
                axis: 'content',
                measured: true,
                logicalBytes: 4096,
                measuredAt: HEAD_OID,
              },
              {
                axis: 'bogus-axis',
                measured: true,
                logicalBytes: 4096,
                measuredAt: HEAD_OID,
              },
            ],
          },
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: b0.probeText,
      });
      expect(dupUnknown.errors.join('\n')).toMatch(/duplicate axis "content"/);
      expect(dupUnknown.errors.join('\n')).toMatch(/invalid axis "bogus-axis"/);
    });

    it('refuses a probe whose metadata axis is unsupported on the running platform, on every platform', () => {
      const darwinBundle = makeSyntheticProbe({
        axesOverrides: {
          metadata: {
            passed: false,
            xattrsSupported: false,
            xattrsUnsupportedPlatform: true,
            xattrsObservedCount: 0,
          },
        },
      });
      const resDarwin = checkArtifacts({
        files: makeTransformFiles('extract-repack', darwinBundle),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityProbeText: darwinBundle.probeText,
      });
      expect(resDarwin.errors.join('\n')).toMatch(
        /fidelity-probe\.json binding failed for axis "metadata": probe recorded passed=false/,
      );
    });

    it('refuses a hardlinked target: an aliased tree measures the source against itself', () => {
      const root = mkdtempSync(join(tmpdir(), 'r46-alias-'));
      try {
        const src = join(root, 'src');
        const dst = join(root, 'dst');
        mkdirSync(src);
        mkdirSync(dst);
        writeFileSync(join(src, 'a.txt'), 'hello world\n');
        writeFileSync(join(src, 'b.bin'), Buffer.alloc(4096, 7));
        // cp -al equivalent: same inodes, distinct paths and realpaths.
        linkSync(join(src, 'a.txt'), join(dst, 'a.txt'));
        linkSync(join(src, 'b.bin'), join(dst, 'b.bin'));
        expect(() =>
          measureFidelityTrees({
            sourceDir: src,
            targetDir: dst,
            headRefOid: HEAD_OID,
          }),
        ).toThrow(/share inode/);
        // Negative control: an independent copy is not refused by this guard.
        const dst2 = join(root, 'dst2');
        mkdirSync(dst2);
        writeFileSync(join(dst2, 'a.txt'), 'hello world\n');
        writeFileSync(join(dst2, 'b.bin'), Buffer.alloc(4096, 7));
        let independentError = null;
        try {
          measureFidelityTrees({
            sourceDir: src,
            targetDir: dst2,
            headRefOid: HEAD_OID,
          });
        } catch (err) {
          independentError = err;
        }
        expect(String(independentError?.message ?? '')).not.toMatch(
          /share inode/,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // Review R12-2: the metadata axis needs Linux xattrs, and the fixture needs
    // GNU `touch -d` plus `mkfifo`. On darwin/win32 CPython still exposes
    // os.setxattr, so `xattrAttached` is true while the probe forces
    // xattrsSupported=false — the real-tree round can only be refused there.
    // The refusal itself is pinned on every platform by the test above.
    it('runs measureFidelityTrees on real trees and verifies CLI --fidelity-probe + --fidelity-probe-sha256 binding and planted-file refusal', ({
      skip,
    }) => {
      if (process.platform !== 'linux') skip();
      const root = mkdtempSync(join(tmpdir(), 'verify-pr-fidelity-cli-'));
      tmpDirs.push(root);
      const src = join(root, 'src');
      const dst = join(root, 'dst');
      mkdirSync(src);
      mkdirSync(dst);

      const fixedTime = new Date('2026-11-28T00:00:00.000Z');
      for (const dir of [src, dst]) {
        writeFileSync(join(dir, 'hello.txt'), 'alpha-beta-gamma\n');
        chmodSync(join(dir, 'hello.txt'), 0o640);
        linkSync(join(dir, 'hello.txt'), join(dir, 'hello-hardlink.txt'));
        symlinkSync('hello.txt', join(dir, 'hello-sym'));
        symlinkSync('nonexistent-target', join(dir, 'dangling-sym'));
        const sparseFd = openSync(join(dir, 'sparse.bin'), 'w');
        try {
          truncateSync(join(dir, 'sparse.bin'), 2 * 1024 * 1024);
          writeSync(sparseFd, Buffer.from('SPARSE'), 0, 6, 0);
        } finally {
          closeSync(sparseFd);
        }
        execFileSync('mkfifo', [join(dir, 'pipe.fifo')]);
        execFileSync('touch', [
          '-h',
          '-d',
          fixedTime.toISOString(),
          join(dir, 'hello.txt'),
          join(dir, 'hello-sym'),
          join(dir, 'dangling-sym'),
          join(dir, 'sparse.bin'),
          join(dir, 'pipe.fifo'),
        ]);
      }

      // Attach a real user xattr via python3 os.setxattr (same syscall family as verify-pr-fidelity-probe.mjs).
      const setXattr = spawnSync('python3', [
        '-c',
        'import os, sys\nfor p in sys.argv[1:]:\n  os.setxattr(p, "user.qwen_verify", b"v1")',
        join(src, 'hello.txt'),
        join(dst, 'hello.txt'),
      ]);
      const xattrAttached = setXattr.status === 0;

      const measured = measureFidelityTrees({
        sourceDir: src,
        targetDir: dst,
        headRefOid: HEAD_OID,
      });
      const probeText = `${JSON.stringify(measured, null, 2)}\n`;
      const probePath = join(root, 'fidelity-probe.json');
      const probeSha = sha256(probeText);
      writeFileSync(probePath, probeText);

      const rev = writeEmptyReviewBinding(root);
      const ctxText = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 18581,
        baseRefOid: BASE_OID,
        headRefOid: HEAD_OID,
        reviewSha256: rev.reviewSha256,
        fidelityTriggerPaths: ['scripts/repack-rootfs.mjs'],
        trustClassification: {
          prTrust: 'local-owner',
          executionClass: 'trusted-shared-kernel',
          headRefOid: HEAD_OID,
        },
      });
      const ctxPath = join(root, 'pr.json');
      writeFileSync(ctxPath, ctxText);
      const ctxSha = sha256(ctxText);

      const artDir = join(root, 'artifacts');
      mkdirSync(artDir);
      const gateJson = JSON.stringify({
        gate: 'require-isolation',
        passed: true,
        at: '2026-11-28T00:00:00.000Z',
        signals: ['container=docker', '/.dockerenv'],
        observed: ['/.dockerenv'],
        credentialFree: true,
        uid: measured.uid,
        nonceSha256: NONCE_SHA256,
      });
      writeFileSync(
        join(artDir, 'report.md'),
        [
          `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
          '',
          '## Methodology',
          '',
          '**Boundary.** Ran inside a detached container.',
          '**Transform.** extract-repack.',
          '',
          `Manifest ${measured.manifestSha256.slice(0, 12)} bound.`,
        ].join('\n'),
      );
      writeFileSync(join(artDir, 'verdict.txt'), 'merge-ready\n');
      writeFileSync(
        join(artDir, 'assertions.json'),
        JSON.stringify({
          pass: 5,
          fail: 0,
          total: 5,
          transform: 'extract-repack',
          transformRecord: buildAssertionsTransformRecord(measured),
          fidelityAxesHead: HEAD_OID,
          fidelityAxes: buildAssertionsFidelityAxes(measured),
        }),
      );
      writeFileSync(
        join(artDir, 'boundary.json'),
        JSON.stringify({
          mode: 'container',
          detail: 'docker --network none',
        }),
      );
      writeFileSync(join(artDir, 'boundary-gate.json'), gateJson);
      writeFileSync(join(artDir, 'run.log'), `container-nonce: ${NONCE}\n`);

      const baseCliArgs = [
        SCRIPT,
        '--context',
        ctxPath,
        '--context-sha256',
        ctxSha,
        ...rev.reviewArgs,
      ];

      const runReal = spawnSync(
        process.execPath,
        [
          ...baseCliArgs,
          '--fidelity-probe',
          probePath,
          '--fidelity-probe-sha256',
          probeSha,
          artDir,
        ],
        { encoding: 'utf8' },
      );

      if (measured.uid !== 0 && xattrAttached) {
        expect(runReal.status, runReal.stdout + runReal.stderr).toBe(0);
      } else if (measured.uid === 0) {
        expect(runReal.status).toBe(1);
        expect(runReal.stdout).toMatch(/probe ran as uid=0/);
      } else {
        expect(runReal.status).toBe(1);
        expect(runReal.stdout).toMatch(
          /extended attributes|probe recorded passed=false/,
        );
      }

      // Wrong --fidelity-probe-sha256 exits 1.
      const wrongSha = spawnSync(
        process.execPath,
        [
          ...baseCliArgs,
          '--fidelity-probe',
          probePath,
          '--fidelity-probe-sha256',
          '0'.repeat(64),
          artDir,
        ],
        { encoding: 'utf8' },
      );
      expect(wrongSha.status).toBe(1);
      expect(wrongSha.stderr).toMatch(/does not match --fidelity-probe-sha256/);

      // Planted fidelity-probe.json inside PR-writable artifact directory is refused.
      writeFileSync(join(artDir, 'fidelity-probe.json'), probeText);
      const planted = spawnSync(
        process.execPath,
        [
          ...baseCliArgs,
          '--fidelity-probe',
          probePath,
          '--fidelity-probe-sha256',
          probeSha,
          artDir,
        ],
        { encoding: 'utf8' },
      );
      expect(planted.status).toBe(1);
      expect(planted.stdout + planted.stderr).toMatch(
        /fidelity-probe\.json must not reside inside the PR-writable artifact directory/,
      );

      // Verify verify-pr-fidelity-probe.mjs CLI and per-axis degradation detection.
      const probeCli = fileURLToPath(
        new URL('../../scripts/verify-pr-fidelity-probe.mjs', import.meta.url),
      );
      const cliOut = join(root, 'cli-probe.json');
      const probeCliRes = spawnSync(
        process.execPath,
        [
          probeCli,
          '--source',
          src,
          '--target',
          dst,
          '--head',
          HEAD_OID,
          '--out',
          cliOut,
        ],
        { encoding: 'utf8' },
      );
      if (measured.uid !== 0 && xattrAttached) {
        expect(
          probeCliRes.status,
          probeCliRes.stdout + probeCliRes.stderr,
        ).toBe(0);
        expect(probeCliRes.stdout).toMatch(/probe-sha256/);
        expect(existsSync(cliOut)).toBe(true);
      }

      // Per-axis real degradation: drop FIFO, split hardlink, tamper xattr/content, de-sparsify.
      unlinkSync(join(dst, 'pipe.fifo'));
      unlinkSync(join(dst, 'hello-hardlink.txt'));
      writeFileSync(join(dst, 'hello-hardlink.txt'), 'alpha-beta-gamma\n');
      writeFileSync(join(dst, 'hello.txt'), 'MODIFIED\n');
      writeFileSync(join(dst, 'sparse.bin'), Buffer.alloc(64 * 1024, 1));
      const degraded = measureFidelityTrees({
        sourceDir: src,
        targetDir: dst,
        headRefOid: HEAD_OID,
      });
      expect(degraded.axes['file-type'].passed).toBe(false);
      expect(degraded.axes['inode-topology'].passed).toBe(false);
      expect(degraded.axes.metadata.passed).toBe(false);
      expect(degraded.axes.content.passed).toBe(false);
      expect(degraded.axes['sparse-layout'].passed).toBe(false);
    });

    it('R20-2: non-UTF-8 filenames stay byte-keyed so a dropped file is reported missing', () => {
      if (process.platform === 'win32') return;
      const root = mkdtempSync(join(tmpdir(), 'r20-2-bytes-'));
      try {
        const src = join(root, 'src');
        const dst = join(root, 'dst');
        mkdirSync(src);
        mkdirSync(dst);
        const srcBuf = Buffer.from(src, 'utf8');
        const ffPath = Buffer.concat([
          srcBuf,
          Buffer.from('/'),
          Buffer.from([0xff]),
        ]);
        const decoyPath = Buffer.concat([
          srcBuf,
          Buffer.from('/'),
          Buffer.from([0xef, 0xbf, 0xbd]),
        ]);
        writeFileSync(ffPath, 'ghost\n');
        writeFileSync(decoyPath, 'decoy\n');
        writeFileSync(join(dst, '\uFFFD'), 'decoy\n');
        const probe = measureFidelityTrees({
          sourceDir: src,
          targetDir: dst,
          headRefOid: HEAD_OID,
        });
        expect(probe.axes['file-type'].mismatchDetails).toContain(
          'missing:\\xff',
        );
        expect(probe.axes.content.mismatchDetails).toContain('content:\\xff');
        expect(probe.axes['file-type'].passed).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('R20-3: FIFO capability falls back to python3 when mkfifo is off PATH and keeps the requirement', () => {
      if (process.platform !== 'linux') return;
      const root = mkdtempSync(join(tmpdir(), 'r20-3-fifo-'));
      const prevPath = process.env.PATH;
      try {
        const src = join(root, 'src');
        const dst = join(root, 'dst');
        mkdirSync(src);
        mkdirSync(dst);
        for (const dir of [src, dst]) {
          writeFileSync(join(dir, 'a.txt'), 'x\n');
          symlinkSync('a.txt', join(dir, 's'));
          symlinkSync('missing', join(dir, 'dangling'));
        }
        const python = spawnSync('which', ['python3'], { encoding: 'utf8' });
        if (python.status !== 0 || !python.stdout.trim()) return;
        const bin = join(root, 'bin');
        mkdirSync(bin);
        symlinkSync(python.stdout.trim(), join(bin, 'python3'));
        process.env.PATH = bin;
        const probe = measureFidelityTrees({
          sourceDir: src,
          targetDir: dst,
          headRefOid: HEAD_OID,
        });
        expect(probe.axes['file-type'].fifoSupported).toBe(true);
        expect(probe.axes['file-type'].missingRequiredTypes).toContain('fifo');
        expect(probe.axes['file-type'].passed).toBe(false);
      } finally {
        process.env.PATH = prevPath;
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe('pure structural blocking review extraction, URL citations, and reviewCoverage', () => {
    it('hasBlockingSeverityTag matches explicit tags only outside comments, fenced blocks, inline code, links, zero-counts, and clean verify/lifecycle comments', () => {
      // Positive structural tags.
      expect(hasBlockingSeverityTag('**[P0]** data loss on abort')).toBe(true);
      expect(hasBlockingSeverityTag('[P1] race condition in flush')).toBe(true);
      expect(hasBlockingSeverityTag('[Critical] auth bypass')).toBe(true);
      expect(hasBlockingSeverityTag('【Blocker】缺失校验')).toBe(true);
      expect(hasBlockingSeverityTag('［Ｐ１］全角严重度标签')).toBe(true);
      expect(hasBlockingSeverityTag('- **Critical:** null deref')).toBe(true);
      expect(hasBlockingSeverityTag('### P1 — missing digest binding')).toBe(
        true,
      );
      expect(hasBlockingSeverityTag('> Blocker: still broken')).toBe(true);
      // Heading severity labels without trailing punctuation (Verify-17 F3 K6/K9,
      // Verify-16 F1 G1/G3) accept descriptions & qualifiers while excluding
      // status headings such as `## P1 fixed in …` / `## P1 已修复` (Verify-15 A10).
      expect(hasBlockingSeverityTag('## P1 issues\nDetails follow.')).toBe(
        true,
      );
      expect(
        hasBlockingSeverityTag('## P1 leaking fd in writer\nDetails follow.'),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag('## Critical null deref in writer\nDetails.'),
      ).toBe(true);
      expect(hasBlockingSeverityTag('## P1 (fail-open)\nDetails follow.')).toBe(
        true,
      );
      expect(hasBlockingSeverityTag('## Critical\nDetails follow.')).toBe(true);
      expect(hasBlockingSeverityTag('### **Blocker** regressions')).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '## Critical (0)\n## Critical — 0 issues\n## Critically important\n## P1 fixed in 91e4aa8d — no defect remains\n## P1 已修复',
        ),
      ).toBe(false);

      // Machine-readable qwen-review-ledger JSON (Verify-17 F2).
      expect(
        hasBlockingSeverityTag(
          'Summary text without bracket tags.\n<!-- qwen-review-ledger {"v":1,"round":10,"findings":[{"id":"R1-1","sev":"C","title":"`code` regression"}]} -->',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          'Suggestion only.\n<!-- qwen-review-ledger {"v":1,"round":10,"findings":[{"id":"R1-2","sev":"S","title":"nit"}]} -->',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          'Clean.\n<!-- qwen-review-ledger {"v":1,"round":10,"findings":[]} -->',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          'Example in code:\n```html\n<!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C"}]} -->\n```\n\n    <!-- qwen-review-ledger {"v":1,"findings":[{"sev":"C"}]} -->',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag('<!-- qwen-review-ledger {not-json -->'),
      ).toBe(false);

      // Standalone Markdown pipe-table severity cells (Verify-14 F1 + Verify-17 F3 S1/S2/S5).
      expect(
        hasBlockingSeverityTag(
          '| Severity | Finding |\n| --- | --- |\n| P1 | Retrying a declined payment charges the customer twice. |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| # | Level | Detail |\n| - | - | - |\n| 1 | **Critical** | Session leaks fd |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '> | Severity | Issue |\n> | --- | --- |\n> | 🔴 P0 | Data corruption |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Finding |\n| --- | --- |\n| P1 (fail-open) | Skips guard |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Finding |\n| --- | --- |\n| P1 fail-open | Skips guard |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Finding |\n| --- | --- |\n| P1 🔴 | Skips guard |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Detail | Line |\n| --- | --- | --- |\n| P1 |  | 0 |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Line | Col |\n| --- | --- | --- |\n| P1 | 0 | 0 |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Finding |\n| --- | --- |\n| Critical regression | Leaks fd |',
        ),
      ).toBe(true);
      // Non-severity columns still catch `P1 <word>` (Verify-16 F4/M5) and
      // `Critical <finding-noun>` (Verify-16 F2/G4), plus `Sev.`/`Impact` headers.
      expect(
        hasBlockingSeverityTag(
          '| Finding | Notes |\n| --- | --- |\n| P1 crash | Drops fd |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Finding | Notes |\n| --- | --- |\n| Critical defect | Crash |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Sev. | Notes |\n| --- | --- |\n| Critical timeout | Hangs |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Impact | Notes |\n| --- | --- |\n| Critical regression | Breaks auth |',
        ),
      ).toBe(true);
      // Zero-count 2-column summary rows, non-severity topic cells like `Critical path`
      // (Verify-15 A11), header-only tables, escaped pipes (Verify-17 M8), and
      // inline-code/fenced table cells are not blocking.
      expect(
        hasBlockingSeverityTag(
          '| Metric | Latency |\n| --- | --- |\n| Critical path | 120ms |',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Count |\n| --- | --- |\n| Critical | 0 |\n| P1 | None |\n| Blocker | 无 |',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Note |\n| --- | --- |\n| Critical (0) | All checks clear |',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Note |\n| --- | --- |\n| a \\| P1 | escaped pipe in cell |',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '| Critical | Notes |\n| --- | --- |\n| ok | clean |',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '| Severity | Finding |\n| --- | --- |\n| `P1` | discussing literal token |',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '```md\n| Severity | Finding |\n| --- | --- |\n| P1 | example |\n```',
        ),
      ).toBe(false);

      // CommonMark §4.4 indented code blocks (Verify-14 F3) are masked, while nested
      // bullet items, list continuations and paragraph continuations remain visible.
      // An over-indented fence after a paragraph is NOT a fence: the two ``` runs
      // form a cross-line inline code span, so the label inside is code, not prose.
      // Both vendored markdown-it and marked render it as <code>, which the
      // hand-rolled scanner previously got wrong.
      expect(
        hasBlockingSeverityTag(
          'Paragraph\n    ```\n    [P1] inside over-indented fence\n    ```',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          'Recommend holding merge.\n\n    [P1] ERROR pasted log line',
        ),
      ).toBe(false);
      expect(hasBlockingSeverityTag('    [P1] ERROR pasted log line')).toBe(
        false,
      );
      expect(
        hasBlockingSeverityTag('Log output:\n\n\t[P1] ERROR tab-indented log'),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '> Log output:\n>\n>     [P1] ERROR quoted indented log',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          'Recommend holding merge.\n>     [P1] ERROR quoted indented after paragraph',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag('- parent item\n    - [P1] nested sub-item'),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag('- parent item\n\n  [P1] list continuation'),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag('Summary\n    [P1] paragraph continuation'),
      ).toBe(true);

      // Negative: HTML comments, fenced blocks (including blockquote-nested fences), inline code, links, zero labels.
      expect(
        hasBlockingSeverityTag('<!-- [P1] hidden in html comment -->\nLGTM'),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '<!-- comment 1\nend 1 --> <!-- comment 2\n[P1] hidden in second comment\n-->\nLGTM',
        ),
      ).toBe(false);
      expect(hasBlockingSeverityTag('```md\n[P1] example in fence\n```')).toBe(
        false,
      );
      expect(
        hasBlockingSeverityTag('> ```\n> [Critical] quoted fence\n> ```\nLGTM'),
      ).toBe(false);
      // Quoted fence ends when blockquote ends, so an unquoted [P1] afterward IS visible.
      expect(
        hasBlockingSeverityTag(
          '> ```\n> inside\n\n[P1] real finding after quote',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          'The regex handles `[P1]` and `[Critical]` tokens cleanly.',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          'See [Critical](https://example.com/doc) for context.',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '**Critical:** 0\n**Critical**: 0\n**Critical:** **0**\n**Critical:**\n**P0:** none\nBlocker: 无',
        ),
      ).toBe(false);
      expect(hasBlockingSeverityTag('**Critical:** null deref')).toBe(true);
      expect(hasBlockingSeverityTag('**Critical:** **null deref**')).toBe(true);

      // All /verify-pr reports (CI header or exact attribution footer on the last
      // non-empty line) and bot-authored lifecycle comments are excluded from
      // review-threads.json blocking extraction (prior verify findings are carried
      // forward via previous-report.md, not reviewCoverage; Verify-15 F1 / A18).
      expect(
        hasBlockingSeverityTag(
          '<!-- qwen-triage:verify pr=18581 -->\n**Verdict:** `merge-ready`\nVerified [P1] #discussion_r1 as fixed.',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '<!-- qwen-triage:verify pr=18581 -->\n**Verdict:** `findings`\n| Severity | Finding |\n| --- | --- |\n| P1 | Prior verify finding |',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '<!-- qwen-triage:verify -->\n**Sandboxed verification: ❌ not passed — findings reported**\n[P1] tracked in previous-report.md.',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          'PR #18581 round 2 — **Verdict: findings**\n[P1] tracked in previous-report.md.\n\n_— model via Qwen Code /verify-pr (v1.0; skill 0123456789ab)_',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '<!-- qwen-triage lifecycle -->\nTracking [P1] run.',
          { author: 'github-actions[bot]' },
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '<!-- qwen-triage lifecycle -->\n[P1] human maintainer adopting bot header.',
          { author: 'maintainer-human' },
        ),
      ).toBe(true);

      // Adversarial spoofing controls: bare leading verify header without
      // corroboration (Verify-16 F3/G7), fenced verdict under bare header,
      // quoting a /verify-pr footer or header mid-body, and malformed footers
      // do NOT exempt a maintainer review comment.
      expect(
        hasBlockingSeverityTag(
          '<!-- qwen-triage:verify -->\n[P1] bare verify header without corroboration.',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '<!-- qwen-triage:verify -->\n```md\nVerdict: merge-ready\n```\n[P1] verdict hidden in fence cannot corroborate.',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          'Quoting prior report:\n_— model via Qwen Code /verify-pr (v1.0; skill 0123456789ab)_\n\n[P1] real maintainer blocker after quoted footer.',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          'See prior report:\n<!-- qwen-triage:verify -->\n[P1] real maintainer blocker after mid-body marker.',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '[P1] real blocker with forged non-matching footer.\n\n_— model via Qwen Code /verify-pr (no version)_',
        ),
      ).toBe(true);

      // Verify-18 F1: an emphasis run must not partition exponentially. The
      // star-of-stars spelling hung the publish-lane check on a 36-character
      // comment, so both label paths are pinned to answer promptly.
      for (const stars of [30, 2000]) {
        const heading = `## P1 ${'*'.repeat(stars)}`;
        const started = Date.now();
        expect(hasBlockingSeverityTag(heading)).toBe(true);
        expect(Date.now() - started).toBeLessThan(2000);
        const lineLeading = `P1: ${'*'.repeat(stars)}`;
        const lineStarted = Date.now();
        expect(typeof hasBlockingSeverityTag(lineLeading)).toBe('boolean');
        expect(Date.now() - lineStarted).toBeLessThan(2000);
      }

      // Verify-18 / review R1-1: a rendered label is blocking whatever delimiter
      // the renderer produces, and a literal opener inside an inline code span
      // must not swallow the lines after it.
      expect(
        hasBlockingSeverityTag('- **Critical** Data loss when saving a file.'),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag('- **P0** Data loss when saving a file.'),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Finding | Notes |\n| --- | --- |\n| **Critical:** Null dereference | crash |',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag(
          'Intro `<!--` tail\n\n## P1 leaking fd in writer\n',
        ),
      ).toBe(true);
      expect(
        hasBlockingSeverityTag('Intro `<!--` tail\n\n[P1] still visible\n'),
      ).toBe(true);

      // Verify-18 F2: every severity word takes the same qualified form in any
      // column; the finding-noun allowlist left these invisible.
      for (const noun of [
        'overflow',
        'race',
        'path traversal',
        'use-after-free',
        'double-free',
        'leak',
        'crash',
        '问题',
      ]) {
        expect(
          hasBlockingSeverityTag(
            `| Finding | Notes |\n| --- | --- |\n| Critical ${noun} | Crash |`,
          ),
          noun,
        ).toBe(true);
      }

      // Verify-18 F3: a description opening with a status or zero token is not a
      // discharge; only a complete zero-count or resolution assertion is.
      for (const heading of [
        '## P1 fixed-width buffer overread',
        '## P1 0-click RCE in parser',
        '## Critical verified builds crash',
        '## Critical none of the retry paths work',
        '## P1 无法启动',
        '## P1 fixed in abc1234 but still crashes',
        '## P1 已修复但仍崩溃',
      ]) {
        expect(hasBlockingSeverityTag(heading), heading).toBe(true);
      }
      expect(hasBlockingSeverityTag('## P1: fixed in 91e4aa8d')).toBe(false);
      expect(hasBlockingSeverityTag('## P1 — fixed in abc1234')).toBe(false);
      expect(hasBlockingSeverityTag('## P1 已修复于 abc1234')).toBe(false);
      expect(hasBlockingSeverityTag('## Critical (0)')).toBe(false);
      expect(hasBlockingSeverityTag('## Critical (0 issues)')).toBe(false);
      expect(hasBlockingSeverityTag('## Critical — 0 issues')).toBe(false);

      // Verify-18 F4: a numeric measurement cell is the positive evidence that a
      // two-column row reports a metric, under any header name.
      for (const header of ['Metric', 'Impact', 'Latency', 'Benchmark']) {
        expect(
          hasBlockingSeverityTag(
            `| ${header} | Notes |\n| --- | --- |\n| Critical path | 120ms |`,
          ),
          header,
        ).toBe(false);
        expect(
          hasBlockingSeverityTag(
            `| ${header} | Notes |\n| --- | --- |\n| Critical latency | 1.2s |`,
          ),
          header,
        ).toBe(false);
      }
      expect(
        hasBlockingSeverityTag(
          '| Metric | Latency |\n| --- | --- |\n| Critical path | 120ms |',
        ),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '| Impact | Notes |\n| --- | --- |\n| Critical regression | Crash |',
        ),
      ).toBe(true);
      // A bare number is a count column, not a measurement: it must not
      // discharge a finding row.
      expect(
        hasBlockingSeverityTag(
          '| Finding | Count |\n| --- | --- |\n| Critical overflow | 3 |',
        ),
      ).toBe(true);

      // Verify-19 F2: a spelled-out positive count is a count column too. Only
      // a zero count discharges, and a real measurement keeps its unit.
      for (const count of [
        '1 regression',
        '3 issues',
        '2 occurrences',
        '1 crash',
        '3 failures',
        '3 errors',
        '3 hits',
        '3 cases',
        '3 crashes',
        '3 regressions',
      ]) {
        expect(
          hasBlockingSeverityTag(
            `| Finding | Count |\n| --- | --- |\n| Critical overflow | ${count} |`,
          ),
          count,
        ).toBe(true);
      }
      for (const zero of ['0 issues', '0 crashes', '0 regressions']) {
        expect(
          hasBlockingSeverityTag(
            `| Finding | Count |\n| --- | --- |\n| Critical overflow | ${zero} |`,
          ),
          zero,
        ).toBe(false);
      }
      for (const measure of ['120ms', '3K', '3x', '3 hours', '1.2s', '45%']) {
        expect(
          hasBlockingSeverityTag(
            `| Metric | Value |\n| --- | --- |\n| Critical path | ${measure} |`,
          ),
          measure,
        ).toBe(false);
      }

      // Review R1-1 (round 14): task-list items, emoji-decorated headings and
      // multi-word descriptions are the same label, not unenumerated layouts.
      expect(hasBlockingSeverityTag('- [ ] P1: worker leak')).toBe(true);
      expect(hasBlockingSeverityTag('- [ ] **P1** session leak')).toBe(true);
      expect(hasBlockingSeverityTag('- [x] Critical: session leak')).toBe(true);
      expect(hasBlockingSeverityTag('## 🔴 P1 leaking fd')).toBe(true);
      expect(hasBlockingSeverityTag('## 🔴 Critical null deref')).toBe(true);
      expect(
        hasBlockingSeverityTag(
          '| Finding | Notes |\n| --- | --- |\n| Critical regression in auth | Crash |',
        ),
      ).toBe(true);
      // A fence that is the first child of a list item is code, not a blocker.
      expect(
        hasBlockingSeverityTag('- ```\n  [P1] this is an example\n  ```'),
      ).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '- ```\n  [P1] real blocker\n  ```\n\n[P1] real blocker outside',
        ),
      ).toBe(true);

      // Review R1-1 (round 15): a Setext underline makes the line a heading, a
      // label may put its description on the next line, and a list-child fence
      // that the item never continues does not hide flush-left prose.
      expect(hasBlockingSeverityTag('P1 leaking fd in writer\n===')).toBe(true);
      expect(hasBlockingSeverityTag('Critical null deref in writer\n---')).toBe(
        true,
      );
      expect(hasBlockingSeverityTag('P1 fixed in 91e4aa8d\n===')).toBe(false);
      expect(
        hasBlockingSeverityTag(
          '**Critical:**\nThe collector leaks one fd per round.',
        ),
      ).toBe(true);
      expect(hasBlockingSeverityTag('**Critical:**\n0')).toBe(false);
      expect(hasBlockingSeverityTag('**Critical:**')).toBe(false);
      expect(hasBlockingSeverityTag('- ```\n\n[P1] real finding\n')).toBe(true);

      // The Transform value regex must stay linear on an emphasis run too.
      for (const stars of [30, 2000]) {
        const started = Date.now();
        expect(hasBlockingSeverityTag(`## P1 ${'*'.repeat(stars)}`)).toBe(true);
        expect(Date.now() - started).toBeLessThan(2000);
      }

      // Whitespace consumers must not overlap either: a decoration star with a
      // leading `[ \t]*` made a 20k-space heading take seconds.
      for (const body of [
        `## ${' '.repeat(20000)}x`,
        `- [ ]${' '.repeat(20000)}x`,
        `## ${'🔴'.repeat(10000)}x`,
      ]) {
        const started = Date.now();
        expect(typeof hasBlockingSeverityTag(body)).toBe('boolean');
        expect(Date.now() - started).toBeLessThan(2000);
      }
    });

    it('extractBlockingReviewItems recognises a task-list blocker in a maintainer top-level comment', () => {
      const url =
        'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-310';
      const res = extractBlockingReviewItems(
        {
          threads: [],
          changeRequests: [],
          reviewBodies: [],
          issueComments: [
            {
              url,
              author: 'maintainer',
              association: 'MEMBER',
              body: '- [ ] P1: worker leak',
            },
          ],
        },
        { coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 18581 } },
      );
      expect(res.errors).toEqual([]);
      expect(res.items.map((i) => [i.kind, i.url])).toEqual([
        ['issue-comment', url],
      ]);
    });

    it('extractBlockingReviewItems applies 1 URL = 1 item deterministically (no bilingual duplication, enforces coordinates and trust)', () => {
      const uOpen =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r101';
      const uResBlock =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r102';
      const uResStandingCr =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r105';
      const uResReplyBlocker =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r106';
      const uResLaterMaint =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r107';
      const uResNit =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r103';
      const uResExt =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r104';
      const uCr =
        'https://github.com/QwenLM/qwen-code/pull/18581#pullrequestreview-201';
      const uBodyBilingual =
        'https://github.com/QwenLM/qwen-code/pull/18581#pullrequestreview-202';
      const uBodyDismissed =
        'https://github.com/QwenLM/qwen-code/pull/18581#pullrequestreview-203';
      const uCommentBot =
        'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-301';
      const uCommentExt =
        'https://github.com/QwenLM/qwen-code/pull/18581#issuecomment-302';

      const snap = {
        threads: [
          {
            resolved: false,
            commentCount: 1,
            comments: [
              {
                author: 'alice',
                association: 'NONE',
                url: uOpen,
                body: 'Typo in comment?',
              },
            ],
          },
          {
            resolved: true,
            commentCount: 1,
            comments: [
              {
                author: 'maint',
                association: 'MEMBER',
                url: uResBlock,
                body: '[P1] leaks fd',
              },
            ],
          },
          {
            resolved: true,
            commentCount: 1,
            comments: [
              {
                author: 'maint',
                association: 'OWNER',
                review: uCr,
                url: uResStandingCr,
                body: '[P1] tied to standing CR',
              },
            ],
          },
          {
            resolved: true,
            commentCount: 2,
            comments: [
              {
                author: 'alice',
                association: 'NONE',
                url: uResReplyBlocker,
                body: 'Looks ok?',
              },
              {
                author: 'maint',
                association: 'MEMBER',
                url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r108',
                body: '[P1] non-opening blocker reply',
              },
            ],
          },
          {
            resolved: true,
            commentCount: 2,
            comments: [
              {
                author: 'maint',
                association: 'MEMBER',
                url: uResLaterMaint,
                body: '[P1] opening blocker',
              },
              {
                author: 'maint',
                association: 'MEMBER',
                url: 'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r109',
                body: 'Still seeing this on latest push',
              },
            ],
          },
          {
            resolved: true,
            commentCount: 1,
            comments: [
              {
                author: 'maint',
                association: 'MEMBER',
                url: uResNit,
                body: 'Nit: rename var',
              },
            ],
          },
          {
            resolved: true,
            commentCount: 1,
            comments: [
              {
                author: 'driveby',
                association: 'NONE',
                url: uResExt,
                body: '[P0] false alarm',
              },
            ],
          },
        ],
        changeRequests: [
          {
            author: 'maint',
            association: 'OWNER',
            url: uCr,
            body: '[P1] fix this',
          },
        ],
        reviewCount: 2,
        reviewBodies: [
          // Duplicate URL with changeRequests -> deduplicated to 1 item.
          {
            author: 'maint',
            association: 'OWNER',
            state: 'CHANGES_REQUESTED',
            url: uCr,
            body: '[P1] fix this',
          },
          // Dismissed review body was withdrawn by the maintainer -> ignored.
          {
            author: 'maint',
            association: 'OWNER',
            state: 'DISMISSED',
            url: uBodyDismissed,
            body: '[P1] withdrawn finding',
          },
          // Bilingual review with English + <details> Chinese mirror -> 1 URL = 1 item.
          {
            author: 'maint',
            association: 'COLLABORATOR',
            state: 'COMMENTED',
            url: uBodyBilingual,
            body: [
              '[P1] Missing check A',
              '[P1] Missing check B',
              '<details><summary>中文</summary>',
              '[P1] 缺失检查 A',
              '[P1] 缺失检查 B',
              '</details>',
            ].join('\n'),
          },
        ],
        issueCommentCount: 2,
        issueComments: [
          {
            author: 'qwen-code-review-bot',
            association: 'NONE',
            url: uCommentBot,
            body: 'Critical: uncovered path',
          },
          {
            author: 'external-user',
            association: 'NONE',
            url: uCommentExt,
            body: '[P0] untrusted comment',
          },
        ],
      };

      const res = extractBlockingReviewItems(snap, { coordinates: COORDS });
      expect(res.errors).toEqual([]);
      expect(
        res.items.map((i) => ({
          kind: i.kind,
          resolved: i.resolved,
          url: i.url,
        })),
      ).toEqual([
        { kind: 'review-thread', resolved: false, url: uOpen },
        { kind: 'review-thread', resolved: true, url: uResBlock },
        { kind: 'review-thread', resolved: false, url: uResStandingCr },
        { kind: 'review-thread', resolved: false, url: uResReplyBlocker },
        { kind: 'review-thread', resolved: false, url: uResLaterMaint },
        { kind: 'change-request', resolved: false, url: uCr },
        { kind: 'review-body', resolved: false, url: uBodyBilingual },
        { kind: 'review-body', resolved: false, url: uBodyBilingual },
        { kind: 'issue-comment', resolved: false, url: uCommentBot },
      ]);

      // Cross-PR URL and invalid JSON fail closed.
      const crossPr = extractBlockingReviewItems(
        {
          threads: [],
          changeRequests: [
            {
              author: 'maint',
              association: 'MEMBER',
              url: 'https://github.com/QwenLM/qwen-code/pull/99999#pullrequestreview-1',
              body: '[P1] wrong PR',
            },
          ],
          reviewBodies: [],
          issueComments: [],
        },
        { coordinates: COORDS },
      );
      expect(crossPr.errors.join('\n')).toMatch(
        /does not belong to QwenLM\/qwen-code#18581/,
      );
      expect(checkReviewThreads('{not-json').errors).toEqual([
        '--review-threads is not valid JSON',
      ]);
      const malformedEntries = extractBlockingReviewItems({
        threads: [
          { resolved: false, commentCount: 3, comments: [] },
          {
            resolved: false,
            comments: [{ author: 'maint', body: '[P1] no url' }],
          },
        ],
        changeRequests: [{ author: 'maint', association: 'MEMBER', url: '' }],
        reviewBodies: [],
        issueComments: [],
      });
      expect(malformedEntries.errors).toEqual([
        '--review-threads thread is missing a comment URL (no comments fetched)',
        '--review-threads thread is missing a comment URL',
        '--review-threads changeRequest is missing a URL',
      ]);
      expect(malformedEntries.items).toEqual([]);
    });

    it('reportMentionsReviewUrl enforces anchor digit boundary and ignores comments/fences while matching backticked anchors', () => {
      const url =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r12';
      expect(reportMentionsReviewUrl(`Verified ${url}.`, url)).toBe(true);
      expect(
        reportMentionsReviewUrl('Verified `#discussion_r12` on head.', url),
      ).toBe(true);
      expect(
        reportMentionsReviewUrl('Verified #discussion_r123 on head.', url),
      ).toBe(false);
      expect(reportMentionsReviewUrl(`<!-- ${url} -->\nClean.`, url)).toBe(
        false,
      );
      expect(reportMentionsReviewUrl(`\`\`\`\n${url}\n\`\`\``, url)).toBe(
        false,
      );
      expect(reportMentionsReviewUrl(`We did not review ${url}`, url)).toBe(
        false,
      );
      expect(reportMentionsReviewUrl(`Not verified ${url}.`, url)).toBe(false);
      expect(reportMentionsReviewUrl(`Unable to verify <${url}>.`, url)).toBe(
        false,
      );
      expect(
        reportMentionsReviewUrl(
          `We haven't actually verified <${url}> yet.`,
          url,
        ),
      ).toBe(false);
      expect(
        reportMentionsReviewUrl(
          `The report does not restate findings 1 and 2 of <${url}>.`,
          url,
        ),
      ).toBe(false);
      expect(
        reportMentionsReviewUrl(`Not a regression — verified ${url}.`, url),
      ).toBe(true);
      expect(
        reportMentionsReviewUrl(
          `We did not find issues when we reviewed ${url}.`,
          url,
        ),
      ).toBe(true);
      expect(reportMentionsReviewUrl(`未能复现，但已验证 ${url}。`, url)).toBe(
        true,
      );
      expect(
        reportMentionsReviewUrl(`We have not\nverified ${url}.`, url),
      ).toBe(false);
      expect(
        reportMentionsReviewUrl(
          `We reviewed ${url} but did not verify it.`,
          url,
        ),
      ).toBe(false);
      expect(reportMentionsReviewUrl(`Unverified ${url}`, url)).toBe(false);
      expect(reportMentionsReviewUrl(`未对 ${url} 进行验证。`, url)).toBe(
        false,
      );
      expect(
        reportMentionsReviewUrl(
          `[We did not verify this finding](${url})`,
          url,
        ),
      ).toBe(false);
      expect(
        reportMentionsReviewUrl(
          `Verified ${url}; the flaky test was not reviewed.`,
          url,
        ),
      ).toBe(true);
      expect(reportMentionsReviewUrl(`Not verified: ${url}`, url)).toBe(false);
      expect(
        reportMentionsReviewUrl(
          `The finding at ${url}, which we did not verify.`,
          url,
        ),
      ).toBe(false);
      expect(reportMentionsReviewUrl(`Never was ${url} verified.`, url)).toBe(
        false,
      );
      expect(
        reportMentionsReviewUrl(
          `We did not verify github.com/QwenLM/qwen-code/pull/18581#discussion_r12.`,
          url,
        ),
      ).toBe(false);
      expect(
        reportMentionsReviewUrl(`We did not review or verify ${url}.`, url),
      ).toBe(false);
      expect(
        reportMentionsReviewUrl(
          `The bug at ${url} did not reproduce on main but reproduced on head.`,
          url,
        ),
      ).toBe(true);
    });

    it('enforces reviewCoverage statuses, resolving-commit OID verification, report/comment citations, and window/hard truncations', () => {
      const uOpen =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r501';
      const uRes =
        'https://github.com/QwenLM/qwen-code/pull/18581#discussion_r502';
      const snap = makeReviewSnap({
        threads: [
          {
            resolved: false,
            commentCount: 1,
            comments: [
              {
                author: 'maint',
                association: 'MEMBER',
                url: uOpen,
                body: '[P1] open bug',
              },
            ],
          },
          {
            resolved: true,
            commentCount: 1,
            comments: [
              {
                author: 'maint',
                association: 'MEMBER',
                url: uRes,
                body: '[P1] resolved bug',
              },
            ],
          },
        ],
      });
      const revSha = sha256(snap);
      const realCommit = '1234abcd5678ef901234abcd5678ef901234abcd';

      // 1. Omitting blocking items blocks merge-ready with exact downstream error prefix.
      const omitted = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: revSha,
        reviewThreadsText: snap,
        fidelityTriggerPaths: [],
        prCommitOids: [realCommit],
      });
      expect(omitted.errors).toContainEqual(
        expect.stringMatching(
          /^merge-ready omits open blocking review-thread /,
        ),
      );
      expect(omitted.errors).toContainEqual(
        expect.stringMatching(
          /^merge-ready omits resolved blocking review-thread /,
        ),
      );

      // 2. Open item cannot be no-defect-claimed, reproduced, or not-measured;
      //    resolved item with bogus commit OID & no report citation is rejected.
      const badDispositions = checkArtifacts({
        files: makePassingFiles({
          assertions: JSON.stringify({
            pass: 3,
            fail: 0,
            total: 3,
            transform: 'none',
            reviewCoverage: [
              { url: uOpen, status: 'no-defect-claimed', reason: 'not a bug' },
              {
                url: uRes,
                status: 'no-defect-claimed',
                resolvedBy: 'deadbeef9999',
                verifiedHead: HEAD_OID,
                reason: 'fixed in commit deadbeef9999',
              },
            ],
          }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: revSha,
        reviewThreadsText: snap,
        fidelityTriggerPaths: [],
        prCommitOids: [realCommit],
      });
      expect(badDispositions.errors.join('\n')).toMatch(
        /cannot dismiss open blocking review-thread .* as no-defect-claimed/,
      );
      expect(badDispositions.errors.join('\n')).toMatch(
        /does not match any commit in host --context/,
      );

      // 3. not-reproduced requires citation in report.md AND comment.md (when present).
      const uncited = checkArtifacts({
        files: makePassingFiles({
          comment: 'Short summary without review anchor.\n',
          assertions: JSON.stringify({
            pass: 3,
            fail: 0,
            total: 3,
            transform: 'none',
            reviewCoverage: [
              {
                url: uOpen,
                status: 'not-reproduced',
                evidence: 're-ran test on head',
              },
              {
                url: uRes,
                status: 'no-defect-claimed',
                resolvedBy: realCommit.slice(0, 10),
                verifiedHead: HEAD_OID,
                reason: `addressed in commit ${realCommit.slice(0, 10)}`,
              },
            ],
          }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: revSha,
        reviewThreadsText: snap,
        fidelityTriggerPaths: [],
        prCommitOids: [realCommit],
      });
      expect(uncited.errors.join('\n')).toMatch(
        /report\.md does not reference verified blocking/,
      );
      expect(uncited.errors.join('\n')).toMatch(
        /comment\.md does not reference verified blocking/,
      );

      // 4. Full valid coverage passes with zero errors.
      const valid = checkArtifacts({
        files: makePassingFiles({
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '**Transform.** none.',
            '',
            'Verified #discussion_r501 on head.',
          ].join('\n'),
          comment: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '',
            `Verified ${uOpen}.`,
            '',
            '_— model via Qwen Code /verify-pr (v1.0; skill 0123456789ab)_',
          ].join('\n'),
          assertions: JSON.stringify({
            pass: 3,
            fail: 0,
            total: 3,
            transform: 'none',
            reviewCoverage: [
              {
                url: uOpen,
                status: 'not-reproduced',
                evidence: 'verified on head',
              },
              {
                url: uRes,
                status: 'no-defect-claimed',
                resolvedBy: realCommit.slice(0, 10),
                verifiedHead: HEAD_OID,
                reason: `fixed in commit ${realCommit.slice(0, 10)}`,
              },
            ],
          }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: revSha,
        reviewThreadsText: snap,
        fidelityTriggerPaths: [],
        prCommitOids: [realCommit],
      });
      expect(valid.errors).toEqual([]);

      // 5. Hard truncation blocks merge-ready unconditionally; window truncation requires structured notCovered.
      const hardTruncSnap = makeReviewSnap({
        threads: [
          {
            resolved: true,
            commentCount: 60,
            comments: [
              { author: 'maint', association: 'MEMBER', url: uRes, body: 'ok' },
            ],
          },
        ],
      });
      const hardTrunc = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: sha256(hardTruncSnap),
        reviewThreadsText: hardTruncSnap,
        fidelityTriggerPaths: [],
      });
      expect(hardTrunc.errors[0]).toMatch(
        /^merge-ready is not allowed when --review-threads snapshot is truncated/,
      );

      const winTruncSnap = makeReviewSnap({
        issueCommentCount: 120,
        issueComments: [],
      });
      const winMissing = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: sha256(winTruncSnap),
        reviewThreadsText: winTruncSnap,
        fidelityTriggerPaths: [],
      });
      expect(winMissing.errors[0]).toMatch(
        /^merge-ready requires \{ kind: "issueComments", detail \} in assertions\.json notCovered for the detected window truncation:/,
      );

      const winCovered = checkArtifacts({
        files: makePassingFiles({
          report: [
            `PR #18581 (${HEAD_OID}) — **Verdict: merge-ready**`,
            '',
            '## Methodology',
            '',
            '**Boundary.** Ran inside a detached container.',
            '**Transform.** none.',
            '',
            '**未覆盖**',
            '- 顶层评论共 120 条，GraphQL 快照仅抓取最新 100 条。',
          ].join('\n'),
          assertions: JSON.stringify({
            pass: 3,
            fail: 0,
            total: 3,
            transform: 'none',
            notCovered: [
              {
                kind: 'issueComments',
                detail: '120 total comments; GraphQL window holds latest 100',
              },
            ],
          }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        hasHostContext: true,
        expectedReviewSha256: sha256(winTruncSnap),
        reviewThreadsText: winTruncSnap,
        fidelityTriggerPaths: [],
      });
      expect(winCovered.errors).toEqual([]);
      expect(winCovered.warnings.join('\n')).not.toMatch(
        /Not covered section does not name/,
      );

      // 6. Malformed reviewCoverage & publishLane/context binding gates.
      const malformedCov = checkArtifacts({
        files: makePassingFiles({
          assertions: JSON.stringify({
            pass: 3,
            fail: 0,
            total: 3,
            transform: 'none',
            reviewCoverage: [
              { url: uOpen, status: 'not-reproduced', evidence: '' },
              { url: uOpen, status: 'reproduced', evidence: 'dup' },
              { url: uRes, status: 'not-measured', reason: '' },
              { url: '', status: 'bogus' },
            ],
          }),
        }),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        coordinates: COORDS,
        fidelityTriggerPaths: [],
      });
      expect(malformedCov.errors.join('\n')).toMatch(
        /needs a non-empty evidence string/,
      );
      expect(malformedCov.errors.join('\n')).toMatch(
        /needs a non-empty reason string/,
      );
      expect(malformedCov.errors.join('\n')).toMatch(
        /each need a non-empty url and status/,
      );

      expect(REVIEW_COVERAGE_STATUSES).toEqual([
        'reproduced',
        'not-reproduced',
        'not-measured',
        'no-defect-claimed',
      ]);

      const noHostPublish = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        publishLane: true,
        hasHostContext: false,
      });
      expect(noHostPublish.errors.join('\n')).toMatch(
        /merge-ready on the publish lane requires a host --context snapshot/,
      );

      const legacyHost = checkArtifacts({
        files: makePassingFiles(),
        expectedBase: BASE_OID,
        expectedHead: HEAD_OID,
        hasHostContext: true,
        expectedReviewSha256: undefined,
      });
      expect(legacyHost.errors.join('\n')).toMatch(/predates reviewSha256/);
    });

    it('enforces CLI --review-threads digest binding, --require-guard pairing, and planted-file refusal', () => {
      const root = mkdtempSync(join(tmpdir(), 'verify-pr-review-cli-'));
      tmpDirs.push(root);
      const artDir = join(root, 'artifacts');
      mkdirSync(artDir);
      const revPath = join(root, 'review-threads.json');
      writeFileSync(revPath, EMPTY_REVIEW_TEXT);

      const ctxText = JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 18581,
        baseRefOid: BASE_OID,
        headRefOid: HEAD_OID,
        reviewSha256: EMPTY_REVIEW_SHA256,
        fidelityTriggerPaths: [],
        trustClassification: {
          prTrust: 'local-owner',
          executionClass: 'trusted-shared-kernel',
          headRefOid: HEAD_OID,
        },
      });
      const ctxPath = join(root, 'pr.json');
      writeFileSync(ctxPath, ctxText);
      const ctxSha = sha256(ctxText);

      const files = makePassingFiles();
      writeFileSync(join(artDir, 'report.md'), files.report);
      writeFileSync(join(artDir, 'verdict.txt'), files.verdict);
      writeFileSync(join(artDir, 'assertions.json'), files.assertions);
      writeFileSync(join(artDir, 'boundary.json'), files.boundary);
      writeFileSync(join(artDir, 'boundary-gate.json'), files.boundaryGate);
      writeFileSync(join(artDir, 'run.log'), files.containerNonceLog);

      // Happy path.
      const ok = spawnSync(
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
          EMPTY_REVIEW_SHA256,
          artDir,
        ],
        { encoding: 'utf8' },
      );
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);

      // Digest mismatch fails closed.
      const badDigest = spawnSync(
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
          '0'.repeat(64),
          artDir,
        ],
        { encoding: 'utf8' },
      );
      expect(badDigest.status).toBe(1);
      expect(badDigest.stderr).toMatch(
        /does not match --review-threads-sha256/,
      );

      // --review-threads-sha256 without --review-threads exits 2.
      const shaOnly = spawnSync(
        process.execPath,
        [SCRIPT, '--review-threads-sha256', EMPTY_REVIEW_SHA256, artDir],
        { encoding: 'utf8' },
      );
      expect(shaOnly.status).toBe(2);

      // Planted review-threads.json inside PR-writable artifact directory is refused.
      writeFileSync(join(artDir, 'review-threads.json'), EMPTY_REVIEW_TEXT);
      const planted = spawnSync(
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
          EMPTY_REVIEW_SHA256,
          artDir,
        ],
        { encoding: 'utf8' },
      );
      expect(planted.status).toBe(1);
      expect(planted.stdout).toMatch(
        /review-threads\.json must not reside inside the PR-writable artifact directory/,
      );
    });
  });
});

describe('bwrap lightweight backend contract', () => {
  const BASE = 'a'.repeat(40);
  const sha256 = (text) =>
    createHash('sha256').update(text, 'utf8').digest('hex');
  const ANCHOR = {
    expectedBase: BASE,
    expectedHead: HEAD,
    coordinates: { owner: 'QwenLM', repo: 'qwen-code', number: 17185 },
    expectedContextSha256: 'c'.repeat(64),
  };

  function makeBwrapExecRecord(overrides = {}) {
    return {
      schemaVersion: 'verify-pr-exec-record-v1',
      runId: 'bw-run-01',
      repo: 'QwenLM/qwen-code',
      pr: 17185,
      baseRefOid: BASE,
      headRefOid: HEAD,
      contextDigest: 'c'.repeat(64),
      prTrust: 'collaborator',
      executionClass: 'trusted-shared-kernel',
      backend: 'bwrap',
      backendVersion: '0.4.0',
      platform: 'linux-x64',
      trustedInputDigest: 'a'.repeat(64),
      launchPolicyDigest: 'b'.repeat(64),
      startedAt: '2026-12-01T10:00:00.000Z',
      endedAt: '2026-12-01T10:01:00.000Z',
      destroyedAt: '2026-12-01T10:01:01.000Z',
      teardownStatus: 'destroyed',
      diskDestroyed: true,
      tokenRevoked: true,
      outputStatus: 'complete',
      workerPid: 43210,
      workerExe: '/usr/bin/bwrap',
      workerExitEvidence: 'absent',
      bwrapIsolation: {
        namespacesUnshared: ['user', 'mnt', 'pid', 'net', 'ipc', 'uts'],
        minimalRoot: true,
        credentialFreeEnv: true,
        seccompNestedUsernsBlocked: true,
        resourceBudgetMode: 'prlimit-only',
      },
      ...overrides,
    };
  }

  function makeBwrapBoundary(rec, recText, overrides = {}) {
    return {
      mode: 'bwrap',
      backend: rec.backend,
      executionClass: rec.executionClass,
      prTrust: rec.prTrust,
      runId: rec.runId,
      headRefOid: rec.headRefOid,
      executionRecordSha256: sha256(recText),
      writtenBy: 'verify-pr-vm-lifecycle',
      writtenAfterTeardown: true,
      ...overrides,
    };
  }

  it('accepts a valid trusted-shared-kernel bwrap execution-record and mode:bwrap boundary, and refuses missing/invalid isolation fields or hardware-isolated downgrade', () => {
    const rec = makeBwrapExecRecord();
    const recText = JSON.stringify(rec);
    const recSha = sha256(recText);

    expect(
      checkExecutionRecord(recText, {
        ...ANCHOR,
        expectedSha256: recSha,
        actualSha256: recSha,
      }).errors,
    ).toEqual([]);

    const boundaryText = JSON.stringify(makeBwrapBoundary(rec, recText));
    expect(
      checkBoundary(boundaryText, null, {
        coordinates: ANCHOR.coordinates,
        executionRecord: rec,
        executionRecordSha256: recSha,
      }).errors,
    ).toEqual([]);

    // Guest-written boundary.json without host --execution-record is refused.
    expect(checkBoundary(boundaryText, null).errors.join('\n')).toMatch(
      /mode bwrap requires a host-held --execution-record/,
    );

    // R2-6: anti-forgery cross-checks on every field compared against execution-record.json.
    for (const [field, badValue] of [
      ['backend', 'container'],
      ['executionClass', 'hardware-isolated'],
      ['prTrust', 'external'],
      ['runId', 'bw-different-round'],
      ['headRefOid', 'f'.repeat(40)],
    ]) {
      const tamperedBoundary = JSON.stringify(
        makeBwrapBoundary(rec, recText, { [field]: badValue }),
      );
      const res = checkBoundary(tamperedBoundary, null, {
        coordinates: ANCHOR.coordinates,
        executionRecord: rec,
        executionRecordSha256: recSha,
      });
      expect(res.errors.join('\n'), `perturbed ${field}`).toMatch(
        new RegExp(
          `boundary\\.json ${field} .* must match execution-record\\.json`,
        ),
      );
    }

    // Hardware-isolated requirement refuses bwrap execution-record and boundary.
    expect(
      checkExecutionRecord(recText, {
        ...ANCHOR,
        requiredExecutionClass: 'hardware-isolated',
      }).errors.join('\n'),
    ).toMatch(
      /violates host context requirement executionClass=hardware-isolated/,
    );
    expect(
      checkExecutionRecord(
        JSON.stringify(makeBwrapExecRecord({ prTrust: 'external' })),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/prTrust=external requires executionClass=hardware-isolated/);
    expect(
      checkExecutionRecord(
        JSON.stringify(
          makeBwrapExecRecord({ executionClass: 'hardware-isolated' }),
        ),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/executionClass=hardware-isolated requires backend in/);

    // Missing namespaces, non-minimal root (--ro-bind / /), bad budget mode, or absent bwrapIsolation refused.
    expect(
      checkExecutionRecord(
        JSON.stringify(makeBwrapExecRecord({ bwrapIsolation: null })),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/bwrapIsolation is required/);
    expect(
      checkExecutionRecord(
        JSON.stringify(
          makeBwrapExecRecord({
            bwrapIsolation: {
              ...rec.bwrapIsolation,
              namespacesUnshared: ['user', 'mnt'],
            },
          }),
        ),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/missing required namespaces: pid, net, ipc, uts/);
    expect(
      checkExecutionRecord(
        JSON.stringify(
          makeBwrapExecRecord({
            bwrapIsolation: { ...rec.bwrapIsolation, minimalRoot: false },
          }),
        ),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/minimalRoot must be true/);
    // F1: seccompNestedUsernsBlocked=false must be rejected at both record and artifact gates.
    const noSeccompRec = makeBwrapExecRecord({
      bwrapIsolation: {
        ...rec.bwrapIsolation,
        seccompNestedUsernsBlocked: false,
      },
    });
    const noSeccompText = JSON.stringify(noSeccompRec);
    const noSeccompSha = sha256(noSeccompText);
    expect(
      checkExecutionRecord(noSeccompText, ANCHOR).errors.join('\n'),
    ).toMatch(/seccompNestedUsernsBlocked must be true/);
    expect(
      checkArtifacts({
        files: validFiles({
          report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** Bubblewrap (bwrap) trusted-shared-kernel sandbox.\n**Transform.** none.\n`,
          boundary: JSON.stringify(
            makeBwrapBoundary(noSeccompRec, noSeccompText),
          ),
          boundaryGate: null,
        }),
        evidence: ['01-ab-cells.png'],
        expectedBase: BASE,
        expectedHead: HEAD,
        coordinates: ANCHOR.coordinates,
        expectedContextSha256: 'c'.repeat(64),
        executionRecordText: noSeccompText,
        executionRecordSha256: noSeccompSha,
      }).errors.join('\n'),
    ).toMatch(/seccompNestedUsernsBlocked must be true/);
    // M4 + R1-14: pin all five previously untested bwrap rejection branches.
    expect(
      checkExecutionRecord(
        JSON.stringify(makeBwrapExecRecord({ workerExitEvidence: 'alive' })),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/workerExitEvidence must be "absent"/);
    expect(
      checkExecutionRecord(
        JSON.stringify(
          makeBwrapExecRecord({
            bwrapIsolation: { ...rec.bwrapIsolation, credentialFreeEnv: false },
          }),
        ),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/credentialFreeEnv must be true/);
    expect(
      checkExecutionRecord(
        JSON.stringify(makeBwrapExecRecord({ workerPid: 1 })),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/workerPid must be an integer > 1/);
    expect(
      checkExecutionRecord(
        JSON.stringify(makeBwrapExecRecord({ workerExe: '' })),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/workerExe is required/);
    expect(
      checkBoundary(
        JSON.stringify(
          makeBwrapBoundary(rec, recText, { writtenAfterTeardown: false }),
        ),
        null,
        {
          coordinates: ANCHOR.coordinates,
          executionRecord: rec,
          executionRecordSha256: recSha,
        },
      ).errors.join('\n'),
    ).toMatch(/writtenAfterTeardown: true/);

    // Deferred :6893: record-side executionClass and backend guards inside checkBoundary.
    const hwRec = makeBwrapExecRecord({ executionClass: 'hardware-isolated' });
    const hwRecText = JSON.stringify(hwRec);
    expect(
      checkBoundary(
        JSON.stringify(
          makeBwrapBoundary(hwRec, hwRecText, {
            executionClass: 'hardware-isolated',
          }),
        ),
        null,
        {
          coordinates: ANCHOR.coordinates,
          executionRecord: hwRec,
          executionRecordSha256: sha256(hwRecText),
        },
      ).errors.join('\n'),
    ).toMatch(/requires executionClass=trusted-shared-kernel/);
    const contRec = makeBwrapExecRecord({ backend: 'container' });
    const contRecText = JSON.stringify(contRec);
    expect(
      checkBoundary(
        JSON.stringify(
          makeBwrapBoundary(contRec, contRecText, { backend: 'container' }),
        ),
        null,
        {
          coordinates: ANCHOR.coordinates,
          executionRecord: contRec,
          executionRecordSha256: sha256(contRecText),
        },
      ).errors.join('\n'),
    ).toMatch(/requires backend bwrap/);
    expect(
      checkBoundary(
        JSON.stringify(
          makeBwrapBoundary(rec, recText, {
            executionRecordSha256: '0'.repeat(64),
          }),
        ),
        null,
        {
          coordinates: ANCHOR.coordinates,
          executionRecord: rec,
          executionRecordSha256: recSha,
        },
      ).errors.join('\n'),
    ).toMatch(/executionRecordSha256 must match/);
    expect(
      checkExecutionRecord(
        JSON.stringify(
          makeBwrapExecRecord({
            bwrapIsolation: {
              ...rec.bwrapIsolation,
              resourceBudgetMode: 'unlimited',
            },
          }),
        ),
        ANCHOR,
      ).errors.join('\n'),
    ).toMatch(/resourceBudgetMode must be one of prlimit-only/);

    // Container boundary contradicting a bwrap execution-record is refused.
    expect(
      checkBoundary(
        JSON.stringify({ mode: 'container', detail: 'node:22-bookworm' }),
        JSON.stringify({
          gate: 'require-isolation',
          passed: true,
          observed: ['/.dockerenv'],
          signals: ['/.dockerenv'],
          credentialFree: true,
        }),
        { executionRecord: rec },
      ).errors.join('\n'),
    ).toMatch(
      /mode container contradicts execution-record\.json backend="bwrap"/,
    );

    // Hardware-isolated checkArtifacts rejects mode:bwrap.
    const hwCheck = checkArtifacts({
      files: validFiles({
        report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** Bubblewrap (bwrap) trusted-shared-kernel sandbox.\n**Transform.** none.\n`,
        boundary: boundaryText,
        boundaryGate: null,
      }),
      evidence: ['01-ab-cells.png'],
      expectedBase: BASE,
      expectedHead: HEAD,
      coordinates: ANCHOR.coordinates,
      expectedContextSha256: 'c'.repeat(64),
      executionRecordText: recText,
      executionRecordSha256: recSha,
      requiredExecutionClass: 'hardware-isolated',
    });
    expect(hwCheck.errors.join('\n')).toMatch(
      /boundary\.json mode bwrap violates host context requirement executionClass=hardware-isolated/,
    );

    // R8-2: positive backend disclosure + structured mode=/backend= check
    // instead of a hand-rolled English negation grammar. A line that never
    // names bwrap/bubblewrap is warned; truthful comparative/toolchain lines
    // that name bwrap stay silent; structured mode=/backend= mismatches warn.
    for (const missingBackendProse of [
      'Ran in node:22-bookworm.',
      'Ran inside a Docker container.',
      'Ran with Docker.',
      'The round ran a Docker container.',
      'image node:22-bookworm',
      'The round used no container image and no VM.',
      'Used a VM.',
    ]) {
      const missingWarn = checkArtifacts({
        files: validFiles({
          report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** ${missingBackendProse}\n**Transform.** none.\n`,
          boundary: boundaryText,
          boundaryGate: null,
        }),
        evidence: ['01-ab-cells.png'],
        expectedBase: BASE,
        expectedHead: HEAD,
        coordinates: ANCHOR.coordinates,
        expectedContextSha256: 'c'.repeat(64),
        executionRecordText: recText,
        executionRecordSha256: recSha,
      });
      expect(missingWarn.errors, missingBackendProse).toEqual([]);
      expect(missingWarn.warnings.join('\n'), missingBackendProse).toMatch(
        /does not name the recorded bwrap sandbox/,
      );
    }

    for (const truthfulProse of [
      'bwrap sandbox on this host (Docker unavailable: no node:22 image, no --network none policy).',
      'bwrap sandbox sharing the host kernel, not a virtual machine.',
      'Bubblewrap (bwrap) sandbox (KVM unavailable; sha256:1234abcd; uid:1000; 12:30 UTC).',
      'bwrap sandbox running node:test with node:fs helpers.',
      'bwrap sandbox on the host, node:22.23.5, no --network none.',
      'Ran in a Docker-free bwrap sandbox.',
      'Ran in a container-free bwrap sandbox.',
      'No container was used; the round ran inside bwrap with no network access.',
      'bwrap sandbox using the host node:22 toolchain.',
      'bwrap sandbox; tests ran via node:22.',
      'bwrap sandbox: minimal tmpfs root, --unshare-net, host toolchain only rather than a container image.',
      'bwrap sandbox, unlike a container image, shares the host kernel.',
      'bwrap sandbox, as opposed to running in Docker.',
      'bwrap sandbox (mode=bwrap, backend=bubblewrap, network mode: unshare-net).',
      'bwrap sandbox; compatible-mode=v1 upstream.',
      'bwrap sandbox; backend=bwrap.',
      'bwrap sandbox; backend=bubblewrap.',
      'bwrap sandbox; execution mode=prlimit-only.',
      'bwrap sandbox; network mode=unshare-net.',
      'bwrap sandbox; seccomp mode=2 active.',
    ]) {
      const noWarn = checkArtifacts({
        files: validFiles({
          report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** ${truthfulProse}\n**Transform.** none.\n`,
          boundary: boundaryText,
          boundaryGate: null,
        }),
        evidence: ['01-ab-cells.png'],
        expectedBase: BASE,
        expectedHead: HEAD,
        coordinates: ANCHOR.coordinates,
        expectedContextSha256: 'c'.repeat(64),
        executionRecordText: recText,
        executionRecordSha256: recSha,
      });
      expect(noWarn.errors, truthfulProse).toEqual([]);
      expect(noWarn.warnings, truthfulProse).toEqual([]);
    }

    for (const badTokenProse of [
      'bwrap sandbox (mode=container).',
      'bwrap sandbox; backend=container.',
      'bwrap sandbox; backend=microvm',
      'bwrap sandbox; mode: "waived"',
      'bwrap sandbox; mode: "docker".',
      'bwrap sandbox; backend: "docker"',
      'bwrap sandbox; execution mode=prlimit-only, mode=container.',
    ]) {
      const tokenWarn = checkArtifacts({
        files: validFiles({
          report: `merge-ready · 4 passed · 0 failed · 4 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** ${badTokenProse}\n**Transform.** none.\n`,
          boundary: boundaryText,
          boundaryGate: null,
        }),
        evidence: ['01-ab-cells.png'],
        expectedBase: BASE,
        expectedHead: HEAD,
        coordinates: ANCHOR.coordinates,
        expectedContextSha256: 'c'.repeat(64),
        executionRecordText: recText,
        executionRecordSha256: recSha,
      });
      expect(tokenWarn.errors, badTokenProse).toEqual([]);
      expect(tokenWarn.warnings.join('\n'), badTokenProse).toMatch(
        /structured boundary token contradicts boundary\.json/,
      );
    }

    // Preflight host/VM executionApproval contradicts mode:bwrap.
    const approvalConflict = executionApprovalErrors(boundaryText, {
      executionApproval: commentApproval({ mode: 'waived' }),
    });
    expect(approvalConflict.join('\n')).toMatch(
      /contradicts boundary\.json mode bwrap/,
    );
  });

  it('7453914632: CLI accepts >16 MiB combined host context snapshots (up to 32 MiB) and refuses >32 MiB', () => {
    const root = mkdtempSync(join(tmpdir(), 'vpc-bigctx-'));
    try {
      const hostDir = join(root, 'host');
      const roundDir = join(
        root,
        'repo',
        'tmp',
        `pr${ANCHOR.coordinates.number}-verify-20261206-120000`,
      );
      mkdirSync(hostDir, { recursive: true });
      mkdirSync(join(roundDir, 'evidence'), { recursive: true });
      writeFileSync(join(roundDir, 'evidence', '01-ab.png'), 'png');
      writeFileSync(join(roundDir, 'verdict.txt'), 'merge-ready\n');
      writeFileSync(
        join(roundDir, 'assertions.json'),
        JSON.stringify({ pass: 1, fail: 0, total: 1, transform: 'none' }),
      );
      writeFileSync(
        join(roundDir, 'report.md'),
        `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** bwrap sandbox; backend=bwrap.\n**Transform.** none.\n`,
      );
      writeFileSync(
        join(roundDir, 'context.json'),
        JSON.stringify({
          repo: 'QwenLM/qwen-code',
          pr: 18900,
          baseRefOid: BASE,
          headRefOid: HEAD,
        }),
      );

      const bigReview = writeEmptyReviewBinding(
        hostDir,
        'big-review-threads.json',
      );
      const bigCtxText = JSON.stringify({
        repo: `${ANCHOR.coordinates.owner}/${ANCHOR.coordinates.repo}`,
        pr: ANCHOR.coordinates.number,
        baseRefOid: BASE,
        headRefOid: HEAD,
        reviewSha256: bigReview.reviewSha256,
        fidelityTriggerPaths: bigReview.fidelityTriggerPaths,
        trustClassification: {
          prTrust: 'collaborator',
          executionClass: 'trusted-shared-kernel',
          escalationReasons: [],
        },
        reviewState: {
          threads: [{ id: 'PRRT_big', body: 'R'.repeat(16_900_000) }],
        },
      });
      expect(Buffer.byteLength(bigCtxText, 'utf8')).toBeGreaterThan(
        16 * 1024 * 1024,
      );
      const bigCtxPath = join(hostDir, 'big-context.json');
      writeFileSync(bigCtxPath, bigCtxText);
      const bigCtxSha = sha256(bigCtxText);

      const rec = makeBwrapExecRecord({ contextDigest: bigCtxSha });
      const recText = JSON.stringify(rec);
      const recPath = join(hostDir, 'execution-record.json');
      writeFileSync(recPath, recText);
      const recSha = sha256(recText);
      writeFileSync(
        join(roundDir, 'context.json'),
        JSON.stringify({
          repo: `${ANCHOR.coordinates.owner}/${ANCHOR.coordinates.repo}`,
          pr: ANCHOR.coordinates.number,
          baseRefOid: BASE,
          headRefOid: HEAD,
        }),
      );
      writeFileSync(
        join(roundDir, 'boundary.json'),
        JSON.stringify(makeBwrapBoundary(rec, recText)),
      );

      const okCli = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          bigCtxPath,
          '--context-sha256',
          bigCtxSha,
          ...bigReview.reviewArgs,
          '--context-root',
          join(root, 'repo'),
          '--execution-record',
          recPath,
          '--execution-record-sha256',
          recSha,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(okCli.status, okCli.stdout + okCli.stderr).toBe(0);

      const overPath = join(hostDir, 'over-32m.json');
      const overText = `{"pad":"${'X'.repeat(32 * 1024 * 1024 + 1024)}"}`;
      writeFileSync(overPath, overText);
      const overSha = sha256(overText);
      const failCli = spawnSync(
        process.execPath,
        [
          SCRIPT,
          '--context',
          overPath,
          '--context-sha256',
          overSha,
          ...bigReview.reviewArgs,
          '--context-root',
          join(root, 'repo'),
          '--execution-record',
          recPath,
          '--execution-record-sha256',
          recSha,
          roundDir,
        ],
        { encoding: 'utf8' },
      );
      expect(failCli.status).toBe(1);
      expect(failCli.stderr).toMatch(/missing or unreadable/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('PR #18609 Round-17/18 review and fidelity regressions', () => {
  const PROBE_CLI = fileURLToPath(
    new URL('../verify-pr-fidelity-probe.mjs', import.meta.url),
  );
  const HEAD = '2490bb3f5143c410d6b740f1c258c58d398538fe';
  const BASE = '085e5578303950a9f39ddc7f3adf6d1c7a4b2072';
  const COORDS_R18 = { owner: 'QwenLM', repo: 'qwen-code', number: 18609 };
  const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

  it('R1-1 & R20-9: handles multi-line inline code comments, inline </details>, fail-closed table counts, Chinese zero count, and inline uppercase P0/P1', () => {
    // Multi-line inline code span containing `<!--` must not swallow the rest.
    expect(
      hasBlockingSeverityTag('Text `a\nx <!-- b`\n\nP0: 3 open issues'),
    ).toBe(true);
    // Inline `</details>` closes a fold opened by `<details>` html_block.
    expect(
      hasBlockingSeverityTag(
        '<details>\n x \n\nvisible text </details>\n\nP0: 3 open issues',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '<details>\n x \n\nAll green.</details>\n\n## Critical: unbounded retry loop in flush',
      ),
    ).toBe(true);
    // Fail-closed table counts: non-metric units stay blocking while closed
    // physical metric units (ms, KB, %, x) remain discharged.
    expect(
      hasBlockingSeverityTag(
        '| Severity | Occurrences |\n| --- | --- |\n| P1 | 4 sites |',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '| Severity | Count |\n| --- | --- |\n| P1 | 1 violation |',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '| Severity | Count |\n| --- | --- |\n| P1 | 2 leaks |',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '| Path | Latency |\n| --- | --- |\n| Critical path | 120ms |',
      ),
    ).toBe(false);
    // Chinese zero count with and without classifier `个`.
    expect(hasBlockingSeverityTag('## Critical：0 个问题')).toBe(false);
    expect(hasBlockingSeverityTag('## Critical：0 问题')).toBe(false);
    // Inline uppercase P0/P1 in prose stays blocking unless zero/resolved.
    expect(
      hasBlockingSeverityTag('There is still a P1 in the writer path.'),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag('One more **P1** here: the retry loop leaks.'),
    ).toBe(true);
    expect(hasBlockingSeverityTag('No P1 remaining after the fix.')).toBe(
      false,
    );
    expect(
      hasBlockingSeverityTag('A [P1 auth bypass](https://x.invalid) is open'),
    ).toBe(true);
    expect(hasBlockingSeverityTag('Fixed P1 in commit abc1234.')).toBe(false);
    expect(
      hasBlockingSeverityTag('Fixed P1 in abc1234, but still leaks fd.'),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag('Pass p0 and p1 coordinates to helper.'),
    ).toBe(false);
    // CommonMark Type-6 html_block tail headings/lists and CJK multi-sentence.
    expect(
      hasBlockingSeverityTag(
        '<details><summary>log</summary>hidden</details>\n## Critical: heading right after html_block',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '<details>x</details>\n- **Critical:** memory leak',
      ),
    ).toBe(true);
    expect(hasBlockingSeverityTag('已修复 P1。发现一个 P1 在退出路径。')).toBe(
      true,
    );
  });

  it('R1-4: keeps inline-code <details>, folded headings, backticked code before Transform, __Methodology__, and Markdown/autolink review citations working', () => {
    const url =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r12345';
    // Markdown links, autolinks, and table links satisfy citation checks while
    // comments, fences, and folds stay rejected.
    expect(
      reportMentionsReviewUrl(`Verified [finding](${url}) on head.`, url),
    ).toBe(true);
    expect(reportMentionsReviewUrl(`Verified [${url}](${url}).`, url)).toBe(
      true,
    );
    expect(reportMentionsReviewUrl(`Verified <${url}>.`, url)).toBe(true);
    expect(
      reportMentionsReviewUrl(
        `| Item | Outcome |\n| --- | --- |\n| [R1](${url}) | not-reproduced |`,
        url,
      ),
    ).toBe(true);
    expect(
      reportMentionsReviewUrl(`<details>[finding](${url})</details>`, url),
    ).toBe(false);
    expect(reportMentionsReviewUrl(`<!-- [finding](${url}) -->`, url)).toBe(
      false,
    );

    // Inline code `<details>`, folded headings inside Methodology, and code
    // spans preceding `**Transform.**` must all extract cleanly.
    const makeFiles = (report) => ({
      verdict: 'merge-ready\n',
      assertions: JSON.stringify({
        pass: 1,
        fail: 0,
        total: 1,
        transform: 'none',
      }),
      report,
      boundary: JSON.stringify({
        mode: 'container',
        detail: 'docker uid=1000',
      }),
      boundaryGate: JSON.stringify({
        gate: 'require-isolation',
        passed: true,
        at: '2026-11-28T00:00:00.000Z',
        signals: ['container=docker', '/.dockerenv'],
        observed: ['/.dockerenv'],
        credentialFree: true,
        uid: 1000,
      }),
    });
    const baseOpts = {
      expectedBase: BASE,
      expectedHead: HEAD,
      coordinates: COORDS_R18,
      hasHostContext: true,
      expectedReviewSha256: sha(
        JSON.stringify({
          threads: [],
          changeRequests: [],
          reviewBodies: [],
          issueComments: [],
        }),
      ),
      reviewThreadsText: JSON.stringify({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [],
      }),
      fidelityTriggerPaths: [],
    };
    const inlineDetailsReport =
      `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n` +
      '## Summary\n\nHandled `<details>` rendering safely.\n\n' +
      '## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n';
    expect(
      checkArtifacts({ ...baseOpts, files: makeFiles(inlineDetailsReport) })
        .errors,
    ).toEqual([]);

    const foldedHeadingReport =
      `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n` +
      '## Methodology\n\n**Boundary.** Container.\n' +
      '<details><summary>raw</summary>\n\n## Raw transcript\n\nok\n</details>\n\n' +
      '**Transform.** none.\n';
    expect(
      checkArtifacts({ ...baseOpts, files: makeFiles(foldedHeadingReport) })
        .errors,
    ).toEqual([]);

    const oneLineBacktickReport =
      `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n` +
      '__Methodology__ — **Boundary.** `docker` — **Transform.** `none`.\n';
    expect(
      checkArtifacts({ ...baseOpts, files: makeFiles(oneLineBacktickReport) })
        .errors,
    ).toEqual([]);
  });

  it('R16-2, R17-6 & D17-1: accepts all-digit/all-letter commit OIDs and resolvedBy, rejects negated commits, blocks human verify-state headers, and parses mixed-case ledgers', () => {
    // R17-6: a human adopting `qwen-triage:verify-state=running` is NOT exempt.
    expect(
      hasBlockingSeverityTag(
        '<!-- qwen-triage:verify-state=running -->\n[Critical] race in flush',
        { author: 'maint' },
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '<!-- qwen-triage:verify-state=running -->\n[Critical] status notice',
        { author: 'qwen-code-ci-bot' },
      ),
    ).toBe(false);
    // D17-1: mixed-case review ledger header is still detected.
    expect(
      hasBlockingSeverityTag(
        '<!-- QWEN-REVIEW-LEDGER {"v":1,"findings":[{"sev":"C"}]} -->\nLooks clean',
      ),
    ).toBe(true);

    // R16-2: all-digit and all-letter 7-40 hex OIDs + structured `resolvedBy`,
    // while negated mentions (`not fixed by commit ...`) are rejected.
    const uRes =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r555';
    const snap = JSON.stringify({
      threads: [
        {
          resolved: true,
          commentCount: 1,
          comments: [
            {
              author: 'maint',
              association: 'MEMBER',
              url: uRes,
              body: '[P1] resolved finding',
            },
          ],
        },
      ],
      changeRequests: [],
      reviewBodies: [],
      issueComments: [],
    });
    const digitOid = '1234567000000000000000000000000000000000';
    const alphaOid = 'deadbeefaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const runWith = (entry, prCommitOids) =>
      checkArtifacts({
        files: {
          verdict: 'merge-ready\n',
          assertions: JSON.stringify({
            pass: 1,
            fail: 0,
            total: 1,
            transform: 'none',
            reviewCoverage: [entry],
          }),
          report: `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
          boundary: JSON.stringify({ mode: 'container', detail: 'docker' }),
          boundaryGate: JSON.stringify({
            gate: 'require-isolation',
            passed: true,
            at: '2026-11-28T00:00:00.000Z',
            signals: ['container=docker', '/.dockerenv'],
            observed: ['/.dockerenv'],
            credentialFree: true,
            uid: 1000,
          }),
        },
        expectedBase: BASE,
        expectedHead: HEAD,
        coordinates: COORDS_R18,
        hasHostContext: true,
        expectedReviewSha256: sha(snap),
        reviewThreadsText: snap,
        fidelityTriggerPaths: [],
        prCommitOids,
      });

    expect(
      runWith(
        {
          url: uRes,
          status: 'no-defect-claimed',
          resolvedBy: '1234567',
          verifiedHead: HEAD,
          reason: 'fixed in commit 1234567',
        },
        [digitOid],
      ).errors,
    ).toEqual([]);
    expect(
      runWith(
        {
          url: uRes,
          status: 'no-defect-claimed',
          resolvedBy: 'deadbeef',
          verifiedHead: HEAD,
          reason: 'fixed in commit deadbeef',
        },
        [alphaOid],
      ).errors,
    ).toEqual([]);
    expect(
      runWith(
        {
          url: uRes,
          status: 'no-defect-claimed',
          resolvedBy: '1234567',
          verifiedHead: HEAD,
          reason: 'addressed on head',
        },
        [digitOid],
      ).errors,
    ).toEqual([]);
    const negated = runWith(
      {
        url: uRes,
        status: 'no-defect-claimed',
        reason: 'not fixed by commit 1234567',
      },
      [digitOid],
    );
    expect(negated.errors.join('\n')).toMatch(/resolving-commit OID/);
    const negatedWithResolvedBy = runWith(
      {
        url: uRes,
        status: 'no-defect-claimed',
        resolvedBy: '1234567',
        reason: 'Reviewed commit 1234567; does not fix the race',
      },
      [digitOid],
    );
    expect(negatedWithResolvedBy.errors.join('\n')).toMatch(
      /resolving-commit OID/,
    );
  });

  it('R17-3, R17-9, R17-11, R17-12 & R13-1: enforces mtime, dangling-symlink, partial-sparse rejection, FIFO --out refusal, unconditional --fidelity-probe-sha256, and ownershipVariationObserved warning', () => {
    if (process.platform !== 'linux') return;
    const root = mkdtempSync(join(tmpdir(), 'verify-r18-probe-'));
    try {
      const src = join(root, 'src');
      const dst = join(root, 'dst');
      const fixedTime = new Date('2026-11-28T12:00:00Z');
      for (const dir of [src, dst]) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'hello.txt'), 'alpha-beta\n');
        linkSync(join(dir, 'hello.txt'), join(dir, 'hello-link.txt'));
        symlinkSync('hello.txt', join(dir, 'valid-sym'));
        symlinkSync('missing-target', join(dir, 'dangling-sym'));
        execFileSync('mkfifo', [join(dir, 'pipe.fifo')]);
        const fd = openSync(join(dir, 'sparse.bin'), 'w');
        try {
          truncateSync(join(dir, 'sparse.bin'), 2 * 1024 * 1024);
          writeSync(fd, Buffer.from('S'), 0, 1, 0);
        } finally {
          closeSync(fd);
        }
        execFileSync('touch', [
          '-h',
          '-d',
          fixedTime.toISOString(),
          join(dir, 'hello.txt'),
          join(dir, 'valid-sym'),
          join(dir, 'dangling-sym'),
          join(dir, 'pipe.fifo'),
          join(dir, 'sparse.bin'),
        ]);
        try {
          execFileSync('python3', [
            '-c',
            'import os, sys; os.setxattr(sys.argv[1], "user.verify_r18", b"ok")',
            join(dir, 'hello.txt'),
          ]);
        } catch {
          return;
        }
      }

      const baseline = measureFidelityTrees({
        sourceDir: src,
        targetDir: dst,
        headRefOid: HEAD,
      });
      expect(baseline.axes['file-type'].passed).toBe(true);
      expect(baseline.axes['file-type'].nonRegularTypesObserved).toContain(
        'dangling-symlink',
      );
      expect(baseline.axes.metadata.passed).toBe(true);
      expect(baseline.axes.metadata.mtimeChecked).toBe(true);
      expect(baseline.axes.metadata.ownershipVariationObserved).toBe(false);
      expect(baseline.axes['sparse-layout'].passed).toBe(true);

      // R17-3: altering mtime must fail metadata axis.
      execFileSync('touch', [
        '-d',
        '2025-01-01T00:00:00Z',
        join(dst, 'hello.txt'),
      ]);
      const badMtime = measureFidelityTrees({
        sourceDir: src,
        targetDir: dst,
        headRefOid: HEAD,
      });
      expect(badMtime.axes.metadata.passed).toBe(false);
      expect(badMtime.axes.metadata.mismatchDetails.join('\n')).toMatch(
        /^mtime:hello\.txt:/m,
      );
      execFileSync('touch', [
        '-d',
        fixedTime.toISOString(),
        join(dst, 'hello.txt'),
      ]);

      // R17-12: partially materializing 99.8% of a 2 MiB sparse file must fail.
      const sfd = openSync(join(dst, 'sparse.bin'), 'r+');
      try {
        const chunk = Buffer.alloc(2 * 1024 * 1024 - 4096, 0x41);
        writeSync(sfd, chunk, 0, chunk.length, 0);
      } finally {
        closeSync(sfd);
      }
      execFileSync('touch', [
        '-d',
        fixedTime.toISOString(),
        join(dst, 'sparse.bin'),
      ]);
      const partialSparse = measureFidelityTrees({
        sourceDir: src,
        targetDir: dst,
        headRefOid: HEAD,
      });
      expect(partialSparse.axes['sparse-layout'].passed).toBe(false);
      expect(
        partialSparse.axes['sparse-layout'].mismatchDetails.join('\n'),
      ).toMatch(/^materialized:sparse\.bin:/m);

      // R17-9: removing dangling-symlink must fail file-type axis.
      unlinkSync(join(src, 'dangling-sym'));
      unlinkSync(join(dst, 'dangling-sym'));
      const noDangling = measureFidelityTrees({
        sourceDir: src,
        targetDir: dst,
        headRefOid: HEAD,
      });
      expect(noDangling.axes['file-type'].passed).toBe(false);
      expect(noDangling.axes['file-type'].missingRequiredTypes).toContain(
        'dangling-symlink',
      );

      // Refuse writing probe --out to a FIFO.
      const outFifo = join(root, 'out.fifo');
      execFileSync('mkfifo', [outFifo]);
      const fifoOutRes = spawnSync(
        process.execPath,
        [
          PROBE_CLI,
          '--source',
          src,
          '--target',
          dst,
          '--head',
          HEAD,
          '--out',
          outFifo,
        ],
        { encoding: 'utf8', timeout: 5000 },
      );
      expect(fifoOutRes.status).toBe(1);
      expect(fifoOutRes.stderr).toMatch(/non-regular|FIFO/i);

      // R17-11: CLI --fidelity-probe without --fidelity-probe-sha256 fails
      // unconditionally even without --require-guard or --publish-lane.
      const probePath = join(root, 'probe.json');
      writeFileSync(probePath, `${JSON.stringify(baseline, null, 2)}\n`);
      const artDir = join(root, 'artifacts');
      mkdirSync(artDir, { recursive: true });
      writeFileSync(join(artDir, 'verdict.txt'), 'merge-ready\n');
      writeFileSync(
        join(artDir, 'report.md'),
        `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** extract-repack.\n\nProbe ${baseline.manifestSha256.slice(0, 12)}.\n`,
      );
      writeFileSync(
        join(artDir, 'assertions.json'),
        JSON.stringify({
          pass: 1,
          fail: 0,
          total: 1,
          transform: 'extract-repack',
          transformRecord: buildAssertionsTransformRecord(baseline),
          fidelityAxesHead: HEAD,
          fidelityAxes: buildAssertionsFidelityAxes(baseline),
        }),
      );
      writeFileSync(
        join(artDir, 'boundary.json'),
        JSON.stringify({ mode: 'container', detail: 'docker' }),
      );
      const noShaCli = spawnSync(
        process.execPath,
        [SCRIPT, '--fidelity-probe', probePath, artDir],
        { encoding: 'utf8' },
      );
      expect(noShaCli.status).toBe(1);
      expect(`${noShaCli.stdout}\n${noShaCli.stderr}`).toMatch(
        /--fidelity-probe requires --fidelity-probe-sha256/,
      );

      // R13-1: passing probe with ownershipVariationObserved=false emits explicit warning.
      const resWarn = checkArtifacts({
        files: {
          verdict: 'merge-ready\n',
          assertions: JSON.stringify({
            pass: 1,
            fail: 0,
            total: 1,
            transform: 'extract-repack',
            transformRecord: buildAssertionsTransformRecord(baseline),
            fidelityAxesHead: HEAD,
            fidelityAxes: buildAssertionsFidelityAxes(baseline),
          }),
          report: `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** extract-repack.\n\nProbe ${baseline.manifestSha256.slice(0, 12)}.\n`,
          boundary: JSON.stringify({ mode: 'container', detail: 'docker' }),
          boundaryGate: JSON.stringify({
            schema: 'verify-pr-boundary-v1',
            mode: 'container',
            uid: baseline.uid,
            headRefOid: HEAD,
          }),
        },
        expectedBase: BASE,
        expectedHead: HEAD,
        coordinates: COORDS_R18,
        fidelityProbeText: JSON.stringify(baseline),
        fidelityTriggerPaths: ['scripts/verify-pr-vm-image.mjs'],
      });
      expect(resWarn.warnings.join('\n')).toMatch(
        /zero cross-owner uid\/gid variation/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('D17-3: CLI --review-threads enforces host-trust refusals (symlink, hardlink, in-tree, digest mismatch)', () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'verify-d17-3-'));
    try {
      const repoDir = join(root, 'repo');
      const artDir = join(repoDir, 'tmp', 'round1');
      const hostDir = join(root, 'host');
      mkdirSync(artDir, { recursive: true });
      mkdirSync(hostDir, { recursive: true });
      const snapText = `${JSON.stringify({ threads: [], changeRequests: [], reviewBodies: [], issueComments: [] })}\n`;
      const snapSha = sha(snapText);
      const ctxText = `${JSON.stringify({
        repo: 'QwenLM/qwen-code',
        pr: 18609,
        baseRefOid: BASE,
        headRefOid: HEAD,
        reviewSha256: snapSha,
        fidelityTriggerPaths: [],
        trustClassification: {
          prTrust: 'collaborator',
          executionClass: 'trusted-shared-kernel',
          escalationReasons: [],
          headRefOid: HEAD,
        },
      })}\n`;
      const ctxPath = join(hostDir, 'pr.json');
      const ctxSha = sha(ctxText);
      writeFileSync(ctxPath, ctxText);
      writeFileSync(join(artDir, 'verdict.txt'), 'merge-ready\n');
      writeFileSync(
        join(artDir, 'report.md'),
        `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`,
      );
      writeFileSync(
        join(artDir, 'assertions.json'),
        JSON.stringify({ pass: 1, fail: 0, total: 1, transform: 'none' }),
      );
      writeFileSync(
        join(artDir, 'boundary.json'),
        JSON.stringify({ mode: 'container', detail: 'docker' }),
      );

      const baseArgs = [
        SCRIPT,
        '--context',
        ctxPath,
        '--context-sha256',
        ctxSha,
        '--context-root',
        repoDir,
      ];

      // 1. Symlinked --review-threads refused.
      const realSnap = join(hostDir, 'real-rt.json');
      const symSnap = join(hostDir, 'sym-rt.json');
      writeFileSync(realSnap, snapText);
      symlinkSync(realSnap, symSnap);
      const symRes = spawnSync(
        process.execPath,
        [
          ...baseArgs,
          '--review-threads',
          symSnap,
          '--review-threads-sha256',
          snapSha,
          artDir,
        ],
        { encoding: 'utf8' },
      );
      expect(symRes.status).toBe(1);
      expect(symRes.stderr).toMatch(/symlink/i);

      // 2. Hardlinked --review-threads refused.
      const hlSnap = join(hostDir, 'hl-rt.json');
      linkSync(realSnap, hlSnap);
      const hlRes = spawnSync(
        process.execPath,
        [
          ...baseArgs,
          '--review-threads',
          hlSnap,
          '--review-threads-sha256',
          snapSha,
          artDir,
        ],
        { encoding: 'utf8' },
      );
      expect(hlRes.status).toBe(1);
      expect(hlRes.stderr).toMatch(/hard\s*link/i);
      unlinkSync(hlSnap);

      // 3. In-tree --review-threads inside PR-writable repoDir refused.
      const inTreeSnap = join(repoDir, 'rt.json');
      writeFileSync(inTreeSnap, snapText);
      const inTreeRes = spawnSync(
        process.execPath,
        [
          ...baseArgs,
          '--review-threads',
          inTreeSnap,
          '--review-threads-sha256',
          snapSha,
          artDir,
        ],
        { encoding: 'utf8' },
      );
      expect(inTreeRes.status).toBe(1);
      expect(inTreeRes.stderr).toMatch(
        /must not point inside the PR-writable worktree/,
      );

      // 4. Digest mismatch refused.
      const badShaRes = spawnSync(
        process.execPath,
        [
          ...baseArgs,
          '--review-threads',
          realSnap,
          '--review-threads-sha256',
          '0'.repeat(64),
          artDir,
        ],
        { encoding: 'utf8' },
      );
      expect(badShaRes.status).toBe(1);
      expect(badShaRes.stderr).toMatch(
        /does not match --review-threads-sha256/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('PR #18609 Round-18 root-cause regressions', () => {
  const HEAD = '2490bb3f5143c410d6b740f1c258c58d398538fe';
  const BASE = '085e5578303950a9f39ddc7f3adf6d1c7a4b2072';
  const COORDS18 = { owner: 'QwenLM', repo: 'qwen-code', number: 18609 };
  const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');
  const gate = () =>
    JSON.stringify({
      gate: 'require-isolation',
      passed: true,
      at: '2026-11-28T00:00:00.000Z',
      signals: ['container=docker', '/.dockerenv'],
      observed: ['/.dockerenv'],
      credentialFree: true,
      uid: 1000,
    });
  const filesFor = (report, extraAssertions = {}) => ({
    verdict: 'merge-ready\n',
    assertions: JSON.stringify({
      pass: 1,
      fail: 0,
      total: 1,
      transform: 'none',
      ...extraAssertions,
    }),
    report,
    boundary: JSON.stringify({ mode: 'container', detail: 'docker' }),
    boundaryGate: gate(),
  });
  const plainReport = `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n## Methodology\n\n**Boundary.** Container.\n**Transform.** none.\n`;

  it('R18-1: only a block-start unterminated <!-- hides the tail; a mid-sentence opener is literal text', () => {
    expect(
      hasBlockingSeverityTag(
        'Unclosed <!-- in the template.\n\n## Findings\n\nP1: yes.',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag('The opener <!-- is P1 the thing to fix.'),
    ).toBe(true);
    // A backslash-escaped backtick leaves the opener mid-sentence as text.
    expect(
      hasBlockingSeverityTag('Intro\n\n\\`<!--\\`\n\n[P1] still visible'),
    ).toBe(true);
    // Negative controls: block-start truncation and code/comment hiding stay.
    expect(hasBlockingSeverityTag('Intro\n\n<!--\n\nP1: hidden.')).toBe(false);
    expect(hasBlockingSeverityTag('```\n<!--\n```\n\n[P1] visible')).toBe(true);
    expect(
      hasBlockingSeverityTag('See `<!--` literally.\n\n[P1] visible'),
    ).toBe(true);
  });

  it('R18-2: a visible label inside a raw HTML block is read, while folds and raw-text elements stay hidden', () => {
    for (const body of [
      '<div>[P1] auth bypass</div>',
      '<p>[P1] auth bypass</p>',
      '<table><tr><td>[P1] auth bypass</td></tr></table>',
      '<h3>[P1] auth bypass</h3>',
      '<div>\n\n[P1] auth bypass\n\n</div>',
    ]) {
      expect(hasBlockingSeverityTag(body), body).toBe(true);
    }
    for (const body of [
      '<details><summary>s</summary>\n\n[P1] hidden\n\n</details>',
      '<script>\n[P1] not visible\n</script>',
      '<style>\n[P1] not visible\n</style>',
      '<!-- [P1] hidden -->',
    ]) {
      expect(hasBlockingSeverityTag(body), body).toBe(false);
    }
    // Text after an inline </details> on the same HTML block stays visible.
    expect(hasBlockingSeverityTag('<details>x</details> [P1] real')).toBe(true);
  });

  it('R19-1: HTML-structure fold classification keeps visible blockers and hides genuine folds', () => {
    // Closed <details> bodies are hidden like GitHub renders them (no
    // opening-line exemption).
    expect(
      hasBlockingSeverityTag(
        '<details> Critical: retry loop leaks fd \n\nAll fine.\n</details>',
      ),
    ).toBe(false);
    // Inline prose P0/P1 mentions survive zero-count prefixes elsewhere.
    expect(
      hasBlockingSeverityTag(
        'Also P1: none of the retry paths release the lock.',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        'The audit found no P1 in the legacy path, but this new P1 leaks an fd.',
      ),
    ).toBe(true);
    // Joint zero prefixes discharge every joined label.
    for (const zero of [
      'no P0 or P1 issues remain',
      '0 P0 and P1 issues remain',
      'no open P0 or P1 blockers',
      'No P0/P1 issues remain',
      '无 P0 或 P1 问题',
    ]) {
      expect(hasBlockingSeverityTag(zero), zero).toBe(false);
    }
    // Chinese zero values need a boundary; word-initial characters stay blocking.
    for (const blocking of [
      'Found P1: 无法启动',
      'Found P1: 零日漏洞',
      'Found P1: 无限制泄漏',
      'Found P1: 暂无修复',
      'Found 10 P1 issues',
      'Found 20 P0 blockers',
      '发现 10 个 P1 问题',
      '共 10 条 P1',
      '共１０ P1 问题',
      'Found P1: 0/10 tests passed',
      'Found P1: 0 of 10 fixed',
      'Found P1: 0.5% failure rate',
    ]) {
      expect(hasBlockingSeverityTag(blocking), blocking).toBe(true);
    }
    for (const zero of [
      'Found P1: 无。',
      'Found P1: 暂无',
      'Found P1: 0.',
      'Found P1: 0 issues',
      'Found P1: 0 open blockers',
      'Found P1: 0 remaining findings',
      'Found P1: 0 known issues',
      'Found P1: 0 (none)',
      'Found P1: zero issues',
      'Found P1: 无问题。',
      'P1: 无问题',
      'Found P1: 暂无问题',
      'Found P1: 无 issues',
      'P1: 零个问题',
      'Found P1：0 个问题，',
      'Found P1：0 个问题）',
      'Found P1: 0 个问题,',
      'Found P0、P1：0 个问题。',
      'Found P0 或 P1：0 个问题。',
      '0 P0 或 P1 问题',
      'P0: 0 open issues',
      'P0: 0 remaining findings',
      'P0: 0 unresolved issues',
      '## P1: 0 open blockers',
      '- P1: 0 open blockers',
      'Known P1: 0, 正常。',
      'Found P1: 0 issues, unable to reproduce.',
      'Found P1: 0 issues, cannot reproduce.',
      'Found P1: 0 issues, does not reproduce.',
      'Found P1: 0 issues, 无法复现。',
      'Found P1: 0 issues, 未复现。',
      'Found P1: 0 issues, regression test added.',
      'Found P1: 0 issues, no crashes or leaks.',
      'Found P1: 0 issues, 无泄漏。',
      'Fixed the P1 in abc1234，无法复现。',
      'Fixed the P1 in abc1234, reproduced before the fix.',
      '<script>x</script\u00A0>LEAK',
      '<style>x</style\u2003>LEAK',
      '已修复 P1，无法复现。',
      '已修复 P1（abc1234），无法复现。',
      'Fixed P1 in abc1234. Still no crashes.',
      'Fixed P1 in abc1234, zero issues remain.',
      'Fixed P1 in abc1234, no remaining issues.',
      'Fixed P1 in abc1234, regression-test suite passes.',
      'Fixed P1 in abc1234. Still passes all tests.',
      'Fixed P1 in abc1234. All tests still pass.',
      'Fixed P1 in abc1234. Remaining work is docs.',
      '已修复 P1，没有崩溃。',
      'Fixed P1 in abc1234. Zero crashes remain.',
      'Fixed P1 in abc1234. No crashes remain.',
      'Fixed P1 in abc1234. None remaining.',
      'Fixed the P1 in abc1234. No P1 remaining after the fix.',
    ]) {
      expect(hasBlockingSeverityTag(zero), zero).toBe(false);
    }
    for (const hidden of [
      'foo <script>P0</script> bar',
      'foo <style>P1</style> bar',
      '<textarea>P0: leak</textarea>',
      'Note: <details><script>var s = " ";</script>P1: crash</details>',
      '<script>\nP1 hidden\n</script x=">P1: leak">',
    ]) {
      expect(hasBlockingSeverityTag(hidden), hidden).toBe(false);
    }
    // Empty inline tags are stripped by GitHub and must not split a label.
    for (const label of [
      'P<select></select>1: assertion fails',
      'P<object></object>1: assertion fails',
      '[P<select></select>1] assertion fails',
      '<div><select>P</select>0: leak</div>',
      '<div><select>P</select>1: leak</div>',
      'P<!--\n-->1: leak',
      'P</div>1: leak',
      'P</li>1: leak',
      'P<script></script>1: leak',
      'P<style></style>1: leak',
      'P<script>x</script>1: leak',
      'P<style>x</style>1: leak',
      '- P<script>x</script>1: leak',
      '# P<script>x</script>1: leak',
      '<div>P<script>x</script>1: leak</div>',
      'Found 1.0 P1',
      'In 2.0 P1 leaks fd',
      'Version 2.0 P1 remains',
      'Found P0: zero issues, but the crash reproduces.',
      'Found P0: 0 (none), the crash reproduces.',
      'Found P0: 0 open issues, but 2 crashes.',
      'See P0: 零个问题, 但崩溃仍存在。',
      'P0: 0issues',
      'Found P0: 0issues',
      'Note: <details open> ok <script>var s = "<details>";</script>P1: crash</details>',
      'foo <script><pre></script> P1: leak',
      'foo <script><code></script> P1: leak',
      '<script></script x="a>b"> P1: leak',
      'Known P1: 0 issues, reproducing on main.',
      '已知 P1：0个问题，可复现。',
      'Fixed the P1 in abc1234, can be reproduced.',
      '<div>İ<script>x</script>P1: leak</div>',
      '<script>\u0130</script>\n\nP1: leak',
      "<div><script>x</script a=b'c>P1: leak</div>",
      '<div><script>x</script a=b">P1: leak</div>',
      'Found P0: 0 issues; still reproduces.',
      'Found P0: 0 issues. Still reproduces on head.',
      'Found P0: 0个问题；仍可复现。',
      'Fixed the P1 in abc1234; still reproduces.',
      'Fixed P1 in abc1234. It still crashes on Windows.',
      'Fixed P1 in abc1234. There is still a crash.',
      'Fixed P1 in abc1234. The crash still reproduces on head.',
      'Found P0: 0 issues. It still reproduces on head.',
      '发现 P0：0 个问题。该问题仍可复现。',
      '<script>x</script>P1: leak',
      '已修复 P1，另一个 P1 出现在 bar.ts。',
      '已修复 P1、另一个 P1 出现在 bar.ts。',
      'Fixed P1 in abc1234. The issue persists.',
      'Fixed P1 in abc1234. It does not pass.',
      'Fixed P1 in abc1234. The failure persists.',
      'No P1 issues, but crash reproduces.',
    ]) {
      expect(hasBlockingSeverityTag(label), label).toBe(true);
    }
    // Raw HTML <code>/<pre> is code context, not prose, except in a fold's
    // visible direct <summary> label.
    expect(hasBlockingSeverityTag('<pre>\n[P1] ERROR pasted log\n</pre>')).toBe(
      false,
    );
    expect(hasBlockingSeverityTag('<code>[P1] ERROR inline</code>')).toBe(
      false,
    );
    expect(
      hasBlockingSeverityTag(
        '<details><summary><code>P1: leak</code></summary>\nbody\n</details>',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '<details open><summary><pre>[P1] leak</pre></summary></details>',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '<details><summary>s</summary><code>[P1] hidden</code></details>',
      ),
    ).toBe(false);
    // </object>, </applet>, and </marquee> close folds opened inside them.
    for (const tag of ['object', 'applet', 'marquee']) {
      expect(
        hasBlockingSeverityTag(
          `<${tag}><details> s hidden</${tag}>P1: visible after ${tag}`,
        ),
        tag,
      ).toBe(true);
    }
    expect(
      hasBlockingSeverityTag(
        '<select><details> s hidden</select> P1: visible after select',
      ),
    ).toBe(true);
    // Table-cell inline blocks inherit their row line, not line 0.
    const tableBlocks = lineMap(
      'Intro\n\n## Methodology\n\n**Boundary.** x\n\n| F | V |\n| --- | --- |\n| **Transform.** | none |\n',
    ).visibleBlocks;
    expect(
      tableBlocks.find((b) => b.text === '**Transform.**')?.startLine,
    ).toBe(8);
    // A bare severity label in its own paragraph labels the next paragraph.
    expect(
      hasBlockingLabel('**Critical**\n\nData loss in the writer path.'),
    ).toBe(true);
    // Multi-line raw HTML keeps its line breaks when building fragments.
    expect(
      hasBlockingSeverityTag(
        '<div>\n**Critical**\nData loss in the writer.\n</div>',
      ),
    ).toBe(true);
    // <details> inside a quoted attribute is text, not a tag.
    expect(
      hasBlockingLabel(
        '<div title="<details>">[P1] unresolved: socket leak in transport.ts</div>',
      ),
    ).toBe(true);
    // Fold depth is attributed to the interior line it belongs to.
    expect(
      lineMap('Summary <details>\nP1 hidden here\n</details> tail\n').fold,
    ).toEqual([0, 1, 0, 0]);
    // The same label-then-blank-line body produces a blocking review item.
    const url =
      'https://github.com/QwenLM/qwen-code/pull/18609#issuecomment-4242';
    expect(
      extractBlockingReviewItems({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [
          {
            author: 'maint',
            association: 'MEMBER',
            url,
            body: '**Critical:**\n\nThe writer never closes the fd.',
          },
        ],
      }).items,
    ).toHaveLength(1);
    // A <summary> is the label GitHub always displays, and `open` shows body.
    expect(
      hasBlockingSeverityTag(
        '<details><summary>[P1] in summary</summary>\n\nbody\n\n</details>',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag('<details open>\n\n[P1] visible\n\n</details>'),
    ).toBe(true);
    // Genuinely hidden fold bodies and inline folds stay non-blocking.
    expect(
      hasBlockingSeverityTag(
        '<details><summary>s</summary>\n\n[P1] hidden\n\n</details>',
      ),
    ).toBe(false);
    expect(
      hasBlockingSeverityTag('<details>[P1] hidden inline</details>'),
    ).toBe(false);
  });

  it('R19-5: HTML container boundaries, comments in attributes/raw-text, split inline tags, and cross-block labels keep visible blockers', () => {
    // A <details> opened inside a markdown block container closes with that
    // container (HTML tree construction), so following headings stay visible.
    expect(
      hasBlockingSeverityTag(
        '> <details> s \n> hidden\n\n## Critical: state machine leaks fd',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '- <details> s\n- hidden\n\nP1: state machine leaks fd',
      ),
    ).toBe(true);
    expect(hasBlockingSeverityTag('# <details> x\n\ntext\n\nP1: leak')).toBe(
      true,
    );
    expect(
      hasBlockingSeverityTag(
        '| a |\n| --- |\n| <details> x |\n\nBlocker: leak',
      ),
    ).toBe(true);
    // Raw HTML comments are lexical: `<!--` inside quotes or raw-text elements
    // is not a comment, and `--!>` closes a comment.
    expect(
      hasBlockingSeverityTag(
        '<div title="<!--">\nlogs\n</div>\n\nP1: state machine leaks fd',
      ),
    ).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '<script>var s="<!--";</script>\n\nP1: leak visible',
      ),
    ).toBe(true);
    expect(hasBlockingSeverityTag('<!-- hidden --!>\n\nP1: leak visible')).toBe(
      true,
    );
    // Inline tags do not split a rendered label.
    expect(hasBlockingSeverityTag('<div>P<span>1</span>: leak</div>')).toBe(
      true,
    );
    expect(hasBlockingSeverityTag('<p><b>Crit</b>ical: leak</p>')).toBe(true);
    expect(hasBlockingSeverityTag('<h3>P<span>1</span> title</h3>')).toBe(true);
    expect(
      hasBlockingSeverityTag(
        '<table><tr><td>P<span>1</span>: leak</td></tr></table>',
      ),
    ).toBe(true);
    // Only a direct <summary> child is the fold label; a nested one stays hidden.
    expect(
      hasBlockingSeverityTag(
        '<details>\n<div><summary>[P1] nested</summary></div>\nbody\n</details>',
      ),
    ).toBe(false);
    expect(
      hasBlockingSeverityTag(
        '<details>\n<summary>[P1] direct</summary>\nbody\n</details>',
      ),
    ).toBe(true);
    // A standalone label also introduces a following heading or table.
    expect(
      hasBlockingLabel(
        '**Critical:**\n\n| Impact | Path |\n| --- | --- |\n| Data loss | writer.ts |',
      ),
    ).toBe(true);
    expect(hasBlockingLabel('**P1:**\n\n## Writer never closes fd')).toBe(true);
    // Comments inside blockquote/list html_blocks map back to source columns
    // without hiding visible labels or exposing hidden comment text.
    expect(hasBlockingLabel('> <div>[P1]<!-- x -->')).toBe(true);
    expect(hasBlockingLabel('> <div>\n> [P1]\n> <!-- x -->\n> </div>')).toBe(
      true,
    );
    expect(hasBlockingLabel('> > > > <!-- hidden [P1] -->')).toBe(false);
    expect(hasBlockingLabel('- <div>[P1]<!-- x -->')).toBe(true);
    // HTML implicit start-tag closure and scope: a new cell closes the previous
    // cell's fold; an outer open fold survives a scoped </details> in a cell.
    expect(
      hasBlockingLabel(
        '<table><tr><td><details> s hidden<td>P1: visible second cell</td></tr></table>',
      ),
    ).toBe(true);
    expect(
      hasBlockingLabel(
        '<table><tr><td><details> s hidden<tr><td>P1: visible second row</td></tr></table>',
      ),
    ).toBe(true);
    expect(
      hasBlockingLabel(
        '<details open> outer <table><tr><td></details><details> inner hidden</td></tr></table> P1: visible after table',
      ),
    ).toBe(true);
    expect(
      hasBlockingLabel(
        '<details open> outer\n\n| h |\n| --- |\n| </details><details> inner hidden |\n\nP1: visible after table\n',
      ),
    ).toBe(true);
    expect(
      hasBlockingLabel(
        '<p>before <details> s hidden</p>P1: hidden by browser details',
      ),
    ).toBe(false);
    expect(
      hasBlockingLabel(
        '<table><details> s x<tr><td>P1: visible in browser</td></tr></table>',
      ),
    ).toBe(true);
    expect(
      hasBlockingLabel(
        '<table><tbody><details> s hidden<tr><td>P1: visible in browser</td></tr></tbody></table>',
      ),
    ).toBe(true);
    expect(
      hasBlockingLabel(
        '<ul><li><details> s hidden<li>P1: hidden by browser</ul>',
      ),
    ).toBe(false);
    expect(
      hasBlockingLabel(
        '<h1><details> s hidden<h2>P1: hidden by browser</h2></details></h1>',
      ),
    ).toBe(false);
    expect(
      hasBlockingLabel(
        '<dl><dt><details> s hidden<dd>P1: hidden by browser</dl>',
      ),
    ).toBe(false);
    // End tags may carry (ignored) attributes; raw text ends at the end tag.
    expect(
      hasBlockingLabel('<div><textarea>x</textarea foo>P1: visible</div>'),
    ).toBe(true);
    expect(
      hasBlockingLabel(
        '<script>var x=1;</script foo>\n\nP1: visible after script',
      ),
    ).toBe(true);
    expect(
      hasBlockingLabel(
        '<script>var x="</script-x><details>";</script>\n\n[P1] visible',
      ),
    ).toBe(true);
    expect(
      hasBlockingLabel('<style></style-x><details></style>\n\n[P1] visible'),
    ).toBe(true);
    // An escaped visible `<!--` is not a comment and does not swallow the real
    // comment later in the line.
    expect(
      hasBlockingLabel('See \\<!-- [P1] hidden --> then <!-- [P1] hidden -->'),
    ).toBe(true);
  });

  it('R18-3: an inline label is discharged only by an anchored resolution assertion, not by a verb anywhere', () => {
    for (const body of [
      'The P1 is in the closed-socket path.',
      'Found a P1 in the verified-email flow.',
      'P1 fixed-width overread',
      'A P1 remains where the resolved handler runs.',
    ]) {
      expect(hasBlockingSeverityTag(body), body).toBe(true);
    }
    expect(hasBlockingSeverityTag('Fixed P1 in commit abc1234.')).toBe(false);
    expect(hasBlockingSeverityTag('We resolved the P1 in abc1234.')).toBe(
      false,
    );
    expect(hasBlockingSeverityTag('已修复 P1 问题。')).toBe(false);
    expect(
      hasBlockingSeverityTag('Fixed P1 in abc1234, but still leaks fd.'),
    ).toBe(true);
    expect(hasBlockingSeverityTag('已修复 P1。发现一个 P1 在退出路径。')).toBe(
      true,
    );
  });

  it('R18-5: no-defect-claimed requires structured resolvedBy + verifiedHead; reason prose is unparsed', () => {
    const url =
      'https://github.com/QwenLM/qwen-code/pull/18609#discussion_r555';
    const snap = JSON.stringify({
      threads: [
        {
          resolved: true,
          commentCount: 1,
          comments: [
            {
              author: 'maint',
              association: 'MEMBER',
              url,
              body: '[P1] race',
            },
          ],
        },
      ],
      changeRequests: [],
      reviewBodies: [],
      issueCommentCount: 0,
      issueComments: [],
    });
    const runWith = (entry, report = plainReport) =>
      checkArtifacts({
        files: filesFor(report, { reviewCoverage: [entry] }),
        expectedBase: BASE,
        expectedHead: HEAD,
        coordinates: COORDS18,
        hasHostContext: true,
        expectedReviewSha256: sha(snap),
        reviewThreadsText: snap,
        fidelityTriggerPaths: [],
        prCommitOids: [
          '1234567000000000000000000000000000000000',
          'deadbeefaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        ],
      });
    const oidError = /resolving-commit OID/;
    for (const reason of [
      'Reverted in commit 1234567; the race is back',
      'Reviewed commit 1234567',
      'not fixed by commit 1234567',
      'Rolled back in commit 1234567',
      'fixed in commit 1234567; does not cover the bwrap lane',
      'fixed in commit 1234567 leaves the parser path broken',
      'fixed in commit 1234567; unrelated socket leak remains',
      'not fixed by commit 1234567; still leaks fd',
      'still reproducible on head',
      'still present in flush',
      'remains broken on head',
      'did not resolve the race',
      'The fix is incomplete',
      'the race still occurs',
      'the race reproduces on head',
      'fixed in commit 1234567, though the race remains',
      'fixed in commit 1234567, but leaves the parser path broken',
      'fixed in commit 1234567, and the race remains',
      'fixed in commit 1234567; continues to leak',
      'fixed in commit 1234567; not yet fixed',
      'fixed in commit 1234567; 仍然存在',
      'fixed in commit 1234567; the bug has not been fixed',
      'fixed in commit 1234567; continues to be broken',
      'fixed in commit 1234567; 仍然有问题',
      'fixed in commit 1234567; 依旧存在',
      'fixed in commit 1234567; still can be reproduced',
      'fixed in commit 1234567; still hangs',
      'fixed in commit 1234567; still overflows',
      'fixed in commit 1234567; still triggers the crash',
      'fixed in commit 1234567; not fully resolved',
      'fixed in commit 1234567; not completely fixed',
      'fixed in commit 1234567; has not been fixed',
      'fixed in commit 1234567; failed to resolve',
      'fixed in commit 1234567; the fix does not work',
      'fixed in commit 1234567; 没有完全修复',
      'fixed in commit 1234567; 部分修复',
      'fixed in commit 1234567; 仍在',
      'fixed in commit 1234567; not actually fixed',
      'fixed in commit 1234567; does not actually fix the race',
      'fixed in commit 1234567; partial fix only',
      'fixed in commit 1234567; not quite fixed',
      'fixed in commit 1234567; 仍可复现',
      'fixed in commit 1234567; 未完全修复',
      '仍可复现',
      '未完全修复',
      'fixed in commit 1234567',
      'resolved by commit deadbeef',
      'addressed on head',
      // R19-3: prose-only reasons are never parsed for substantiation.
      'fixed in commit 1234567; the fd leak survives in the retry path',
      'fixed in commit 1234567; the deadlock can happen under load',
      'fixed in commit 1234567; the race may recur on slow disks',
      'fixed in commit 1234567, however the race shows up again under load',
    ]) {
      expect(
        runWith({ url, status: 'no-defect-claimed', reason }).errors.join('\n'),
        reason,
      ).toMatch(oidError);
    }
    // Missing structured fields / mismatched OID or head fail closed.
    expect(
      runWith({
        url,
        status: 'no-defect-claimed',
        resolvedBy: '1234567',
        reason: 'addressed on head',
      }).errors.join('\n'),
    ).toMatch(/verifiedHead is missing/);
    expect(
      runWith({
        url,
        status: 'no-defect-claimed',
        verifiedHead: HEAD,
        reason: 'addressed on head',
      }).errors.join('\n'),
    ).toMatch(/resolvedBy is missing/);
    expect(
      runWith({
        url,
        status: 'no-defect-claimed',
        resolvedBy: '9999999',
        verifiedHead: HEAD,
        reason: 'addressed on head',
      }).errors.join('\n'),
    ).toMatch(/does not match any commit in host --context/);
    expect(
      runWith({
        url,
        status: 'no-defect-claimed',
        resolvedBy: '1234567',
        verifiedHead: 'c'.repeat(40),
        reason: 'addressed on head',
      }).errors.join('\n'),
    ).toMatch(/does not match verified head/);
    // Structured disposition wins; reason text is never parsed.
    for (const reason of [
      'addressed on head',
      'fixed in commit 1234567',
      'fixed in commit 1234567; the fd leak survives in the retry path',
      'does not reproduce',
      'still works',
      '仍可复现',
    ]) {
      expect(
        runWith({
          url,
          status: 'no-defect-claimed',
          resolvedBy: '1234567',
          verifiedHead: HEAD,
          reason,
        }).errors,
        reason,
      ).toEqual([]);
    }
    expect(
      runWith({
        url,
        status: 'no-defect-claimed',
        resolvedBy: 'deadbeef',
        verifiedHead: HEAD,
        reason: 'addressed on head',
      }).errors,
    ).toEqual([]);
    expect(
      runWith({
        url,
        status: 'no-defect-claimed',
        resolvedBy: '1234567',
        verifiedHead: HEAD.slice(0, 7),
        reason: 'addressed on head',
      }).errors,
    ).toEqual([]);
    // A published citation cannot replace the structured fields.
    const citedReport = `${plainReport}\nBlocking item ${url} remains open.\n`;
    expect(
      runWith(
        {
          url,
          status: 'no-defect-claimed',
          reason:
            'fixed in commit 1234567; the fd leak survives in the retry path',
        },
        citedReport,
      ).errors.join('\n'),
    ).toMatch(oidError);
  });

  it('deferred R18: a single-emphasis *Methodology* opening still hosts the Transform declaration', () => {
    const opts = {
      expectedBase: BASE,
      expectedHead: HEAD,
      coordinates: COORDS18,
      hasHostContext: true,
      expectedReviewSha256: sha(
        JSON.stringify({
          threads: [],
          changeRequests: [],
          reviewBodies: [],
          issueComments: [],
        }),
      ),
      reviewThreadsText: JSON.stringify({
        threads: [],
        changeRequests: [],
        reviewBodies: [],
        issueComments: [],
      }),
      fidelityTriggerPaths: [],
    };
    for (const heading of ['*Methodology*', '_Methodology_']) {
      const report = `merge-ready · 1 passed · 0 failed · 1 total · ${HEAD}\n\n${heading}\n\n**Boundary.** Container.\n**Transform.** none.\n`;
      expect(
        checkArtifacts({ ...opts, files: filesFor(report) }).errors,
        heading,
      ).toEqual([]);
    }
  });
});

describe('PR #18609 Round-18 audit-pass regressions', () => {
  it('masks the real comment, not identical text inside an earlier code span', () => {
    const body = 'See `<!-- x -->` then <!-- x --> [P1] real';
    expect(stripComments(body)).toContain('`<!-- x -->`');
    expect(stripComments(body)).not.toContain('then <!-- x -->');
    expect(hasBlockingSeverityTag(body)).toBe(true);
    // Negative control: when the duplicated text is itself a whole comment,
    // neither the code span nor the comment invents a visible label.
    expect(
      hasBlockingSeverityTag('See `<!-- [P1] a -->` then <!-- [P1] a -->'),
    ).toBe(false);
  });

  it('does not discharge a label headed by an adjectival participle', () => {
    for (const body of [
      'The verified P1 path',
      'The closed P1 socket',
      'This fixed P1 handler',
      'A resolved P1 regression',
    ]) {
      expect(hasBlockingSeverityTag(body), body).toBe(true);
    }
    for (const body of [
      'Fixed P1 in commit abc1234.',
      'We resolved the P1 in abc1234.',
      'Addressed P1 by abc1234.',
      '已修复 P1 问题。',
      'Fixed P1.',
    ]) {
      expect(hasBlockingSeverityTag(body), body).toBe(false);
    }
    expect(
      hasBlockingSeverityTag('Fixed P1 in abc1234, but still leaks fd.'),
    ).toBe(true);
  });
});
