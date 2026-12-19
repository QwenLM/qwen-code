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
  matchGlobPath,
  parseAutofixCiMarker,
  prMatchesSignature,
  stripAutofixCiMarkers,
} from './signature.js';

describe('autofix-ci signature & guardrails', () => {
  describe('classifyInfraFailure', () => {
    it('detects common generic CI infrastructure failures', () => {
      expect(
        classifyInfraFailure('Error: No space left on device (ENOSPC)').isInfra,
      ).toBe(true);
      expect(
        classifyInfraFailure(
          'fatal: RPC failed; curl 56 Recv failure: Connection reset by peer',
        ).isInfra,
      ).toBe(true);
      expect(
        classifyInfraFailure(
          'The runner has received a shutdown signal. This can happen when the runner service is stopped.',
        ).isInfra,
      ).toBe(true);
      expect(
        classifyInfraFailure(
          'Error response from daemon: toomanyrequests: You have reached your pull rate limit',
        ).isInfra,
      ).toBe(true);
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
      expect(
        extractFailureLocus(
          'unit\t2026-12-19T00:00:01Z FAIL src/foo.test.ts > suite > case',
          'Run tests',
        ),
      ).toBe('test:src/foo.test.ts > suite > case');
      expect(
        extractFailureLocus('FAILED tests/test_auth.py::test_login', 'pytest'),
      ).toBe('pytest:tests/test_auth.py::test_login');
      expect(
        extractFailureLocus('--- FAIL: TestRouterDispatch (0.04s)', 'go test'),
      ).toBe('gotest:testrouterdispatch');
      expect(
        extractFailureLocus('test parser::handles_utf8 ... FAILED', 'cargo'),
      ).toBe('cargo:parser::handles_utf8');
      expect(
        extractFailureLocus(
          '[ERROR] com.example.AppTest.validatesToken:42 expected true',
          'mvn test',
        ),
      ).toBe('junit:com.example.apptest.validatestoken');
      expect(
        extractFailureLocus(
          '/home/runner/work/repo/src/index.ts(18,7): error TS2345: Argument of type...',
          'tsc',
        ),
      ).toBe('tsc:index.ts:ts2345');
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
      const parsed = parseAutofixCiMarker(`PR body\n\n${marker}`);
      expect(parsed).toEqual({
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
    });
  });

  describe('glob & diff guardrails', () => {
    it('matches nested and single-segment globs in linear time', () => {
      expect(
        matchGlobPath('.github/workflows/ci.yml', '.github/workflows/**'),
      ).toBe(true);
      expect(
        matchGlobPath(
          '.github/workflows/nested/release.yml',
          '.github/workflows/**',
        ),
      ).toBe(true);
      expect(matchGlobPath('src/index.ts', '.github/workflows/**')).toBe(false);
      expect(matchGlobPath('packages/a/foo.ts', 'packages/*/foo.ts')).toBe(
        true,
      );
      // Adversarial repeated path segments must finish rapidly without backtracking.
      const start = performance.now();
      const longPath = `${'a/'.repeat(60)}target.ts`;
      expect(matchGlobPath(longPath, '**/**/**/**/nope.ts')).toBe(false);
      expect(performance.now() - start).toBeLessThan(100);
    });

    it('rejects protected paths, file/line budget overflow, and newly added test skips', () => {
      expect(
        evaluateDiffGuardrails({
          files: ['.github/workflows/ci.yml'],
          additions: 2,
          deletions: 1,
          patch: '+run: true',
          protectedPaths: ['.github/workflows/**'],
          maxChangedFiles: 10,
          maxNetLines: 300,
          isRevert: false,
        }),
      ).toMatchObject({ ok: false, code: 'protected_path_touched' });

      expect(
        evaluateDiffGuardrails({
          files: ['a.ts', 'b.ts', 'c.ts'],
          additions: 10,
          deletions: 5,
          patch: '+const x = 1;',
          protectedPaths: ['.github/workflows/**'],
          maxChangedFiles: 2,
          maxNetLines: 300,
          isRevert: false,
        }),
      ).toMatchObject({ ok: false, code: 'diff_budget_exceeded' });

      expect(
        evaluateDiffGuardrails({
          files: ['a.ts'],
          additions: 200,
          deletions: 150,
          patch: '+const x = 1;',
          protectedPaths: ['.github/workflows/**'],
          maxChangedFiles: 10,
          maxNetLines: 300,
          isRevert: false,
        }),
      ).toMatchObject({ ok: false, code: 'diff_budget_exceeded' });

      expect(
        evaluateDiffGuardrails({
          files: ['src/foo.test.ts'],
          additions: 1,
          deletions: 1,
          patch:
            '@@ -1 +1 @@\n-it("works", () => {})\n+it.skip("works", () => {})',
          protectedPaths: ['.github/workflows/**'],
          maxChangedFiles: 10,
          maxNetLines: 300,
          isRevert: false,
        }),
      ).toMatchObject({ ok: false, code: 'test_skip_detected' });

      // Revert commits are exempt from anti-skip scanning (e.g. reverting a commit that removed a skip).
      expect(
        evaluateDiffGuardrails({
          files: ['src/foo.test.ts'],
          additions: 1,
          deletions: 1,
          patch: '+it.skip("restored", () => {})',
          protectedPaths: ['.github/workflows/**'],
          maxChangedFiles: 10,
          maxNetLines: 300,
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

    it('rejects catastrophic-backtracking custom regexes and normalizes leading ./ paths', () => {
      expect(isSafeCustomRegex('(a+)+$')).toBe(false);
      expect(isSafeCustomRegex('([a-z]+)*$')).toBe(false);
      expect(isSafeCustomRegex('(a|aa)+$')).toBe(false);
      expect(isSafeCustomRegex('.*.*.*.*.*x')).toBe(false);
      expect(isSafeCustomRegex('a{1,500}')).toBe(false);
      expect(isSafeCustomRegex('(foo)\\1')).toBe(false);
      expect(isSafeCustomRegex('(?<=foo)bar')).toBe(false);
      expect(isSafeCustomRegex('TRANSIENT_ERR_503')).toBe(true);

      const start = performance.now();
      const res = classifyInfraFailure(`${'a'.repeat(40_000)}!`, [
        '(a+)+$',
        '.*.*.*.*.*x',
      ]);
      expect(res.isInfra).toBe(false);
      expect(performance.now() - start).toBeLessThan(100);

      expect(
        matchGlobPath('./.github/workflows/ci.yml', '.github/workflows/**'),
      ).toBe(true);
      expect(
        evaluateDiffGuardrails({
          files: ['.GITHUB/WORKFLOWS/ci.yml'],
          additions: 1,
          deletions: 0,
          patch: '+run: true',
          protectedPaths: ['.github/workflows/**'],
          maxChangedFiles: 10,
          maxNetLines: 300,
          isRevert: false,
        }),
      ).toMatchObject({ ok: false, code: 'protected_path_touched' });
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
      expect(detectAddedTestSkips('+// avoid it.skip( in new tests')).toEqual(
        [],
      );
      expect(
        detectAddedTestSkips(
          '--- a/src/app.ts\n+++ b/src/app.ts\n+const note = "it.skip( is forbidden";',
        ),
      ).toEqual([]);
      expect(
        detectAddedTestSkips(
          '--- a/src/App.java\n+++ b/src/App.java\n+@Disabled("flaky")',
        ),
      ).toEqual([]);
      expect(
        detectAddedTestSkips(
          '--- a/src/AppTest.java\n+++ b/src/AppTest.java\n+@Disabled("flaky")',
        ),
      ).toEqual(['junit_disabled']);
      expect(
        detectAddedTestSkips(
          '--- a/src/foo.test.ts\n+++ b/src/foo.test.ts\n+it.skip("works", () => {})',
        ),
      ).toEqual(['js_ts_test_skip']);
      expect(
        detectAddedTestSkips('--- a/src/lib.rs\n+++ b/src/lib.rs\n+#[ignore]'),
      ).toEqual(['rust_ignore']);
      expect(
        detectAddedTestSkips(
          '--- a/src/lib.go\n+++ b/src/lib.go\n+t.Skip("x")',
        ),
      ).toEqual([]);
      expect(
        detectAddedTestSkips(
          '--- a/src/lib_test.go\n+++ b/src/lib_test.go\n+t.Skip("x")',
        ),
      ).toEqual(['go_t_skip']);
    });
  });
});
