/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: vi.fn(),
  writeStderrLineSafe: vi.fn(),
}));

import { buildChunkAgentPrompt, buildRoleBrief } from './agent-prompt.js';

const PLAN = {
  diffPathAbsolute: '/tmp/diff.txt',
  diffLines: 120,
  diffChars: 4000,
  srcDiffLines: 120,
  testDiffLines: 0,
  docsDiffLines: 0,
  generatedDiffLines: 0,
  wrapperSignal: false,
  chunks: [
    {
      id: 13,
      startLine: 1,
      endLine: 40,
      lines: 40,
      chars: 1200,
      maxLineChars: 80,
      oversized: false,
      files: [
        {
          path: 'packages/cli/src/commands/review/x.test.ts',
          newStart: 1,
          newEnd: 40,
        },
      ],
    },
    {
      id: 14,
      startLine: 41,
      endLine: 80,
      lines: 40,
      chars: 1200,
      maxLineChars: 80,
      oversized: false,
      files: [
        {
          path: 'a.ts',
          newStart: 1,
          newEnd: 40,
        },
      ],
    },
  ],
};

describe('review defect-class heuristics (#13734)', () => {
  const incrementalPlan = {
    ...PLAN,
    incremental: {
      since: 'a'.repeat(40),
      effective: true,
      scope: {
        anchor: 'a'.repeat(40),
        deltaFiles: ['packages/cli/src/commands/review/x.test.ts'],
        interaction: [
          {
            path: 'a.ts',
            importsChanged: ['packages/cli/src/commands/review/x.test.ts'],
          },
        ],
      },
    },
  };

  it('attaches fix-induced regression shapes on every incremental round without triggering critical posture', () => {
    const expectedShapes = [
      'Fix-induced regressions',
      'pre-flight check hoisted above the replay or idempotency lookup',
      'widened condition that collides with an existing classification',
      'handles one state of an enum and leaves sibling states stuck',
      'predicate that is only true on the first turn',
      're-drive placed before the work loop with no terminal classification',
      'forced ordering that never completes on a host lacking the capability',
      'Dropping rows that fail to parse',
      'strict allowlist compared against objects',
      'repair applied after the input was already consumed',
    ];

    const chunkPrompt = buildChunkAgentPrompt(incrementalPlan, 13);
    const rolePrompt = buildRoleBrief(incrementalPlan, '1a');
    const reversePrompt = buildRoleBrief(incrementalPlan, 'reverse-audit', {
      chunk: 13,
    });

    for (const prompt of [chunkPrompt, rolePrompt, reversePrompt]) {
      expect(prompt).not.toContain(
        'Fix-audit round (critical posting posture)',
      );
      for (const phrase of expectedShapes) {
        expect(prompt).toContain(phrase);
      }
    }
    expect(chunkPrompt).toContain(
      "Your files' scopes:\n- packages/cli/src/commands/review/x.test.ts — **changed since the last round**",
    );

    const fixAuditPlan = {
      ...incrementalPlan,
      incremental: {
        ...incrementalPlan.incremental,
        posture: 'critical',
        postureCause: 'round',
      },
    };
    const fixAuditChunk = buildChunkAgentPrompt(fixAuditPlan, 13);
    expect(fixAuditChunk).toContain(
      'Fix-audit round (critical posting posture)',
    );
    expect(fixAuditChunk).toContain('Fix-induced regressions');

    const nonIncremental = buildChunkAgentPrompt(PLAN, 13);
    expect(nonIncremental).not.toContain('Fix-induced regressions');
  });

  it('attaches failure-exit and transient/permanent error rules to 1a (not 6a/6b/6c) and JS/TS additions to 1d', () => {
    const b1a = buildRoleBrief(PLAN, '1a');
    expect(b1a).toContain('Exits after failure paths');
    expect(b1a).toContain('recoveryRequired');
    expect(b1a).toContain('operator exits included');
    expect(b1a).toContain('validation happens before the resource or lock');
    expect(b1a).toContain('Transient versus permanent error classification');
    expect(b1a).toContain('retryable: true');
    expect(b1a).toContain('ENAMETOOLONG');

    for (const undirected of ['6a', '6b', '6c'] as const) {
      expect(buildRoleBrief(PLAN, undirected)).not.toContain(
        'Exits after failure paths',
      );
    }

    const b1d = buildRoleBrief(PLAN, '1d');
    expect(b1d).toContain('extractErrorMessage');
    expect(b1d).toContain('[object Object]');
    expect(b1d).toContain("child process's stdout/stderr `'data'` handler");
  });

  it('attaches mixed-version deployment and semantic-merge rules to 1b and Flyway trial-merge guidance to 7', () => {
    const b1b = buildRoleBrief(PLAN, '1b');
    expect(b1b).toContain('Mixed-version deployment');
    expect(b1b).toContain('old reader does with the new data');
    expect(b1b).toContain('new client does against an old server');
    expect(b1b).toContain('which deploy order is safe');
    expect(b1b).toContain('rollback followed by a re-upgrade works');
    expect(b1b).toContain('no migration notes');
    expect(b1b).toContain('Semantic merge with current `main`');
    expect(b1b).toContain('git show --remerge-diff');
    expect(b1b).toContain('new parallel path');
    expect(b1b).toContain('columns `main` renamed or dropped');

    const b7 = buildRoleBrief(PLAN, '7');
    expect(b7).toContain('Flyway migration collisions');
    expect(b7).toContain('scripts/check-flyway-migrations.js');
    expect(b7).toContain('origin/main');
    expect(b7).toContain('never mutating the shared review worktree');
  });

  it('attaches scale-and-limits checks to 4 and expanded vacuous-test shapes to 5 and test-matrix', () => {
    const b4 = buildRoleBrief(PLAN, '4');
    expect(b4).toContain('Scale and limits');
    expect(b4).toContain('Limits counted in characters instead of bytes');
    expect(b4).toContain(
      'Limits checked before the final, outer serialization',
    );
    expect(b4).toContain('full read or a new connection per unit of work');
    expect(b4).toContain('`LIMIT 1` claim loops');
    expect(b4).toContain('memoised validator followed by `JSON.stringify`');
    expect(b4).toContain('Tiny hostile inputs');

    const b5 = buildRoleBrief(PLAN, '5');
    expect(b5).toContain(
      'mock or stub returns success where the real dependency refuses',
    );
    expect(b5).toContain('fixture value shape the producer never emits');
    expect(b5).toContain('fault injected above the latch');
    expect(b5).toContain('test adapter that performs the production step');
    expect(b5).toContain('helper is tested but the wiring is not');
    expect(b5).toContain('one input violates two conditions at once');
    expect(b5).toContain('schema-tolerance test queries an empty table');
    expect(b5).toContain('test that never executes in CI');
    expect(b5).toContain('@smoke');
    // Severity rule unchanged: missing test remains Suggestion.
    expect(b5).toContain('a missing test is a **Suggestion**');

    const bMatrix = buildRoleBrief(PLAN, 'test-matrix');
    expect(bMatrix).toContain(
      'mock returns success where the real dependency refuses',
    );
    expect(bMatrix).toContain('fixture uses a shape the producer never emits');
    expect(bMatrix).toContain('helper is tested without its production wiring');
    expect(bMatrix).toContain('gated out of CI');
  });

  it('calibrates unexecuted claims, Critical reachability, and locking/retry/ordering/replay fix constraints', () => {
    const finder = buildRoleBrief(PLAN, '1a');
    const chunk = buildChunkAgentPrompt(PLAN, 13);
    for (const prompt of [finder, chunk]) {
      expect(prompt).toContain(
        'Calibrate unexecuted claims and Critical triggers',
      );
      expect(prompt).toContain('witness: not run — <why>');
      expect(prompt).toContain(
        'name a reachable trigger and state whether the default configuration reaches it',
      );
      expect(prompt).toContain('locking, retry, ordering, or replay');
      expect(prompt).toContain('label it **unverified**');
    }

    const verifier = buildRoleBrief(PLAN, 'verify');
    expect(verifier).toContain('runtime, UI, or "CI covers X" claim');
    expect(verifier).toContain(
      'name a reachable trigger and state whether the default configuration reaches it',
    );
  });
});
