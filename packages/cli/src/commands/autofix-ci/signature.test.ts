/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  classifyInfraFailure,
  computeFailureSignature,
  detectAddedTestSkips,
  evaluateDiffGuardrails,
  extractFailureLocus,
  extractSigFromPr,
  formatAutofixCiMarker,
  isAutofixCiPr,
  isSafeCustomRegex,
  isTrustedAutofixCiPr,
  matchGlobPath,
  parseAutofixCiMarker,
  prMatchesSignature,
  stripAutofixCiMarkers,
} from './signature.js';

type GuardrailInput = Parameters<typeof evaluateDiffGuardrails>[0];

const guardrails = (
  input: Partial<GuardrailInput> & Pick<GuardrailInput, 'files'>,
) =>
  evaluateDiffGuardrails({
    additions: 1,
    deletions: 0,
    patch: '',
    protectedPaths: ['.github/workflows/**'],
    maxChangedFiles: 10,
    maxNetLines: 300,
    isRevert: false,
    ...input,
  });

describe('autofix-ci signature & guardrails', () => {
  describe('classifyInfraFailure', () => {
    it('detects common generic CI infrastructure failures', () => {
      for (const log of [
        'Error: No space left on device (ENOSPC)',
        'fatal: RPC failed; curl 56 Recv failure: Connection reset by peer',
        'The runner has received a shutdown signal. This can happen when the runner service is stopped.',
        'Error response from daemon: toomanyrequests: You have reached your pull rate limit',
      ]) {
        expect(classifyInfraFailure(log).isInfra).toBe(true);
      }
    });

    it('does not misclassify ordinary code or test failures as infra', () => {
      const result = classifyInfraFailure(
        'FAIL src/math.test.ts > adds numbers\nAssertionError: expected 3 to be 4',
      );
      expect(result.isInfra).toBe(false);
      expect(result.matchedPatterns).toEqual([]);
    });

    it('supports custom infraFailurePatterns while ignoring invalid regexes', () => {
      const result = classifyInfraFailure('Custom transient outage XYZ-99', [
        '[invalid-regex',
        'XYZ-99',
      ]);
      expect(result.isInfra).toBe(true);
      expect(result.matchedPatterns).toContain('custom:XYZ-99');
    });
  });

  describe('extractFailureLocus & computeFailureSignature', () => {
    it('extracts normalized loci across JS/Python/Go/Rust/Java/TS diagnostics', () => {
      const cases: Array<[string, string, string]> = [
        [
          'unit\t2026-12-19T00:00:01Z FAIL src/foo.test.ts > suite > case',
          'Run tests',
          'test:src/foo.test.ts > suite > case',
        ],
        [
          'FAILED tests/test_auth.py::test_login',
          'pytest',
          'pytest:tests/test_auth.py::test_login',
        ],
        [
          '--- FAIL: TestRouterDispatch (0.04s)',
          'go test',
          'gotest:testrouterdispatch',
        ],
        [
          'test parser::handles_utf8 ... FAILED',
          'cargo',
          'cargo:parser::handles_utf8',
        ],
        [
          '[ERROR] com.example.AppTest.validatesToken:42 expected true',
          'mvn test',
          'junit:com.example.apptest.validatestoken',
        ],
        [
          '/home/runner/work/repo/src/index.ts(18,7): error TS2345: Argument of type...',
          'tsc',
          'tsc:index.ts:ts2345',
        ],
      ];
      for (const [log, step, expected] of cases) {
        expect(extractFailureLocus(log, step)).toBe(expected);
      }
    });

    it('falls back deterministically to the failed step name when logs have no structured pattern', () => {
      expect(
        extractFailureLocus('Process exited with code 1', 'Build App'),
      ).toBe('step:build app');
    });

    it('produces identical sig12 across case and path prefix differences', () => {
      const a = computeFailureSignature({
        workflowName: 'CI',
        jobName: 'Unit Tests',
        locus: 'test:src/a.test.ts:12:4',
      });
      const b = computeFailureSignature({
        workflowName: 'ci',
        jobName: 'unit tests',
        locus: 'test:src/a.test.ts:99:1',
      });
      expect(a.sig12).toHaveLength(12);
      expect(a.sig12).toBe(b.sig12);
    });
  });

  describe('PR marker & deduplication helpers', () => {
    it('round-trips the hidden HTML marker and matches signatures', () => {
      const marker = formatAutofixCiMarker({
        branch: 'main',
        sig12: 'abcdef012345',
        runId: 98765,
      });
      expect(parseAutofixCiMarker(`PR body\n\n${marker}`)).toEqual({
        version: 'v1',
        branch: 'main',
        sig12: 'abcdef012345',
        runId: 98765,
      });

      const pr = {
        headRefName: 'autofix-ci/main-123456-abcdef01-deadbee',
        body: `Summary\n${marker}`,
      };
      expect(isAutofixCiPr(pr)).toBe(true);
      expect(extractSigFromPr(pr)).toBe('abcdef012345');
      expect(prMatchesSignature(pr, 'abcdef012345')).toBe(true);
      expect(prMatchesSignature(pr, 'ffffffffffff')).toBe(false);
    });

    it('falls back to branch naming convention when marker is absent', () => {
      const pr = {
        headRefName: 'autofix-ci/main-123456-abcdef01-1234567',
        body: 'Manual edit removed marker',
      };
      expect(isAutofixCiPr(pr)).toBe(true);
      expect(extractSigFromPr(pr)).toBe('abcdef01');
      expect(prMatchesSignature(pr, 'abcdef012345')).toBe(true);
      const markerWithWf = formatAutofixCiMarker({
        branch: 'release---2026',
        sig12: 'abcdef012345',
        runId: 98765,
        workflowName: 'CI --- Unit',
      });
      expect(parseAutofixCiMarker(markerWithWf)).toMatchObject({
        branch: 'release---2026',
        workflowName: 'CI --- Unit',
      });
      for (const assoc of ['NONE', undefined] as const) {
        expect(
          isTrustedAutofixCiPr({
            number: 9,
            headRefName: 'autofix-ci/main-abcdef01-1234567',
            body: markerWithWf,
            authorAssociation: assoc,
          }),
        ).toBe(false);
      }
      expect(
        isAutofixCiPr({ headRefName: 'feat/human', body: markerWithWf }),
      ).toBe(false);
    });
  });

  describe('glob & diff guardrails', () => {
    it('matches nested and single-segment globs in linear time', () => {
      for (const [p, g, expected] of [
        ['.github/workflows/ci.yml', '.github/workflows/**', true],
        ['.github/workflows/nested/release.yml', '.github/workflows/**', true],
        ['src/index.ts', '.github/workflows/**', false],
        ['packages/a/foo.ts', 'packages/*/foo.ts', true],
        ['./.github/workflows/ci.yml', '.github/workflows/**', true],
      ] as const) {
        expect(matchGlobPath(p, g)).toBe(expected);
      }
      const start = performance.now();
      expect(
        matchGlobPath(`${'a/'.repeat(60)}target.ts`, '**/**/**/**/nope.ts'),
      ).toBe(false);
      expect(performance.now() - start).toBeLessThan(100);
    });

    it('rejects protected paths, file/line budget overflow, and newly added test skips', () => {
      for (const [input, code] of [
        [
          {
            files: ['.github/workflows/ci.yml'],
            additions: 2,
            deletions: 1,
            patch: '+run: true',
          },
          'protected_path_touched',
        ],
        [
          { files: ['.GITHUB/WORKFLOWS/ci.yml'], patch: '+run: true' },
          'protected_path_touched',
        ],
        [
          {
            files: ['a.ts', 'b.ts', 'c.ts'],
            additions: 10,
            deletions: 5,
            patch: '+x',
            maxChangedFiles: 2,
          },
          'diff_budget_exceeded',
        ],
        [
          { files: ['a.ts'], additions: 200, deletions: 150, patch: '+x' },
          'diff_budget_exceeded',
        ],
        [
          {
            files: ['src/foo.test.ts'],
            deletions: 1,
            patch: '@@ -1 +1 @@\n-it("w", () => {})\n+it.skip("w", () => {})',
          },
          'test_skip_detected',
        ],
      ] satisfies Array<[Parameters<typeof guardrails>[0], string]>) {
        expect(guardrails(input)).toMatchObject({ ok: false, code });
      }
      expect(
        guardrails({
          files: ['src/foo.test.ts'],
          deletions: 1,
          patch: '+it.skip("r", () => {})',
          isRevert: true,
        }),
      ).toEqual({ ok: true });
    });

    it('ignores deleted skip lines and only flags added skips', () => {
      expect(
        detectAddedTestSkips(
          '--- a/foo.test.ts\n+++ b/foo.test.ts\n-it.skip("old", () => {})\n+it("fixed", () => {})',
        ),
      ).toEqual([]);
    });

    it('rejects catastrophic-backtracking custom regexes', () => {
      for (const bad of [
        '(a+)+$',
        '([a-z]+)*$',
        '(a|aa)+$',
        '(a?a?)+b',
        '.*.*.*XYZ',
        '[\\s\\S]*[\\s\\S]*XYZ',
        '.{0,}.{0,}x',
        `${'a{0,9}'.repeat(12)}b`,
        `${'(a|a)'.repeat(39)}b`,
        `${'a?'.repeat(10)}a{10}`,
        '(\\(\\(?)+X',
        '[\\s\\S]+[\\s\\S]{0,99}X',
        '..',
        '.*',
        '.+',
        'a{1,500}',
        '(foo)\\1',
        '(?<=foo)bar',
      ]) {
        expect(isSafeCustomRegex(bad)).toBe(false);
      }
      expect(isSafeCustomRegex('TRANSIENT_ERR_503')).toBe(true);
      expect(isSafeCustomRegex('runner.*shutdown')).toBe(true);

      const start = performance.now();
      expect(
        classifyInfraFailure(`${'a'.repeat(40_000)}!`, [
          '(a+)+$',
          '.*.*.*.*.*x',
        ]).isInfra,
      ).toBe(false);
      expect(performance.now() - start).toBeLessThan(100);
    });

    it('reads the trailing authoritative marker even if earlier body text contains a forged marker', () => {
      const forged = formatAutofixCiMarker({
        branch: 'spoof',
        sig12: '000000000000',
        runId: 1,
      });
      const real = formatAutofixCiMarker({
        branch: 'main',
        sig12: 'abcdef012345',
        runId: 42,
      });
      expect(parseAutofixCiMarker(`Summary ${forged}\n\n${real}`)).toEqual({
        version: 'v1',
        branch: 'main',
        sig12: 'abcdef012345',
        runId: 42,
      });
      expect(stripAutofixCiMarkers(`hello ${forged} world`)).toBe(
        'hello  world',
      );
    });

    it('prefers a language-specific locus over a trailing generic exit-code annotation', () => {
      const log = [
        'Run tests\tFAIL src/foo.test.ts > suite > case',
        'Run tests\t##[error]Process completed with exit code 1.',
      ].join('\n');
      expect(extractFailureLocus(log, 'Run tests')).toBe(
        'test:src/foo.test.ts > suite > case',
      );
      expect(
        extractFailureLocus(
          'job\t##[error]Process completed with exit code 1.',
          'Run tests',
        ),
      ).toBe('step:run tests');
      expect(extractFailureLocus('job\t##[error]ENOSPC', 'Run tests')).toBe(
        'gh_error:enospc',
      );
    });

    it('ignores vitest stack frames and only strips real checkout path prefixes', () => {
      const log = [
        'job\t ❯ src/foo.test.ts:12:5',
        'job\t FAIL  src/foo.test.ts > suite > case',
      ].join('\n');
      expect(extractFailureLocus(log, 'Run tests')).toBe(
        'test:src/foo.test.ts > suite > case',
      );
      expect(
        extractFailureLocus(
          'job\t/home/runner/work/repo/src/index.ts(18,7): error TS2345: bad',
          'tsc',
        ),
      ).toBe('tsc:index.ts:ts2345');
      expect(
        extractFailureLocus(
          'job\tFAIL src/tmp/foo.test.ts > suite > case',
          'Run tests',
        ),
      ).toBe('test:src/tmp/foo.test.ts > suite > case');
    });

    it('does not flag comments, string literals, or non-test files as added test skips', () => {
      const cases: Array<[string, string[]]> = [
        ['+// avoid it.skip( in new tests', []],
        [
          '--- a/src/app.ts\n+++ b/src/app.ts\n+const note = "it.skip( is forbidden";',
          [],
        ],
        ['--- a/src/App.java\n+++ b/src/App.java\n+@Disabled("flaky")', []],
        [
          '--- a/src/AppTest.java\n+++ b/src/AppTest.java\n+@Disabled("flaky")',
          ['junit_disabled'],
        ],
        [
          '--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n+it.skip("works", () => {})',
          ['js_ts_test_skip'],
        ],
        [
          'diff --git a/src/foo.test.ts b/src/foo.test.ts\n--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n@@ -1 +1,3 @@\n+++ spoof\n+* flaky */ it.skip.each([1])("x", () => {})\n+it("y", { skip: true }, () => {})',
          ['js_ts_test_skip'],
        ],
        ['--- a/src/lib.rs\n+++ b/src/lib.rs\n+#[ignore]', ['rust_ignore']],
        ['--- a/src/lib.go\n+++ b/src/lib.go\n+t.Skip("x")', []],
        [
          '--- a/src/lib_test.go\n+++ b/src/lib_test.go\n+t.Skip("x")',
          ['go_t_skip'],
        ],
      ];
      for (const [diff, expected] of cases) {
        expect(detectAddedTestSkips(diff)).toEqual(expected);
      }
    });
  });
});
