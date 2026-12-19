/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  AUTOFIX_CI_BRANCH_PREFIX,
  AUTOFIX_CI_MARKER_VERSION,
  type CiOpenPr,
} from './types.js';

export interface InfraClassification {
  isInfra: boolean;
  matchedPatterns: string[];
}

export interface FailureSignature {
  signatureKey: string;
  sig12: string;
  locus: string;
}

export interface ParsedAutofixCiMarker {
  version: string;
  branch: string;
  sig12: string;
  runId: number | null;
}

export interface DiffGuardrailInput {
  files: string[];
  additions: number;
  deletions: number;
  patch: string;
  protectedPaths: readonly string[];
  maxChangedFiles: number;
  maxNetLines: number;
  isRevert: boolean;
}

export type DiffGuardrailVerdict =
  | { ok: true }
  | {
      ok: false;
      code:
        | 'diff_budget_exceeded'
        | 'protected_path_touched'
        | 'test_skip_detected';
      message: string;
    };

/**
 * Generic CI infrastructure failure patterns (repository- and language-agnostic).
 * All patterns avoid nested quantifiers so adversarial logs remain linear-time.
 */
const BUILTIN_INFRA_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  {
    label: 'runner_connection_lost',
    re: /The runner has received a shutdown signal|lost communication with the server|runner(?:[^\n]{0,80})shutdown/i,
  },
  {
    label: 'disk_space_exhausted',
    re: /No space left on device|ENOSPC|System\.IO\.IOException: No space left/i,
  },
  {
    label: 'git_transport_or_checkout_rpc',
    re: /RPC failed; (?:curl|HTTP)|early EOF|index-pack failed|fatal: unable to access|Could not resolve host|Connection reset by peer|TLS handshake timeout/i,
  },
  {
    label: 'container_or_service_init',
    re: /Error response from daemon:|toomanyrequests: You have reached your pull rate limit|failed to initialize container|ImagePullBackOff/i,
  },
  {
    label: 'artifact_or_cache_service',
    re: /Failed to (?:upload|download) artifact|Unable to reserve cache|Service Unavailable \(503\)|502 Bad Gateway|504 Gateway Time-out/i,
  },
  {
    label: 'package_registry_transient',
    re: /ERR_PNPM_FETCH_5\d\d|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|HTTP 50[234]\b/i,
  },
];

const MAX_CUSTOM_PATTERN_LENGTH = 200;
const MAX_CUSTOM_PATTERNS = 20;
const CUSTOM_PATTERN_SAMPLE_BYTES = 32_768;

/**
 * Rejects common catastrophic-backtracking (ReDoS) regex constructs before
 * compiling untrusted user/workspace patterns: nested quantifiers, backreferences,
 * lookbehinds, and quantified alternation groups.
 */
export function isSafeCustomRegex(pattern: string): boolean {
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > MAX_CUSTOM_PATTERN_LENGTH) return false;
  // Disallow backreferences (\1..\9), lookbehinds ((?<...), and huge `{m,n}` bounds (>=100).
  if (/\\[1-9]|\(\?<|\{\d{3,}|\{\d+,\d{3,}/.test(trimmed)) return false;
  // Walk parentheses to detect any group that both contains a quantifier or
  // alternation AND is itself followed by a quantifier, and cap unbounded
  // quantifiers to block ungrouped polynomial ReDoS (e.g. `.*.*.*.*.*x`).
  const groupStack: Array<{ hasQuantifierOrAlt: boolean }> = [];
  let inCharClass = false;
  let unboundedQuantifiers = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      groupStack.push({ hasQuantifierOrAlt: false });
      continue;
    }
    if (ch === ')') {
      const closed = groupStack.pop();
      if (!closed) return false;
      const next = trimmed[i + 1];
      const quantified = next === '+' || next === '*' || next === '{';
      if (quantified && closed.hasQuantifierOrAlt) return false;
      if (groupStack.length > 0 && (closed.hasQuantifierOrAlt || quantified)) {
        groupStack[groupStack.length - 1]!.hasQuantifierOrAlt = true;
      }
      continue;
    }
    if (ch === '+' || ch === '*' || ch === '{' || ch === '|') {
      // Also disallow adjacent quantifiers like `a++` or `a**` or `a+*`.
      const next = trimmed[i + 1];
      if ((ch === '+' || ch === '*') && (next === '+' || next === '*')) {
        return false;
      }
      if (ch === '+' || ch === '*') {
        unboundedQuantifiers++;
        if (unboundedQuantifiers > 3) return false;
      }
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1]!.hasQuantifierOrAlt = true;
      }
    }
  }
  if (inCharClass || groupStack.length !== 0) return false;
  try {
    new RegExp(trimmed, 'i');
    return true;
  } catch {
    return false;
  }
}

export function classifyInfraFailure(
  text: string,
  extraPatterns: readonly string[] = [],
): InfraClassification {
  const sample = text.length > 200_000 ? text.slice(-200_000) : text;
  const matched: string[] = [];
  for (const { label, re } of BUILTIN_INFRA_PATTERNS) {
    if (re.test(sample)) {
      matched.push(label);
    }
  }
  const customSample =
    sample.length > CUSTOM_PATTERN_SAMPLE_BYTES
      ? sample.slice(-CUSTOM_PATTERN_SAMPLE_BYTES)
      : sample;
  const limitedExtras = extraPatterns.slice(0, MAX_CUSTOM_PATTERNS);
  for (const raw of limitedExtras) {
    const trimmed = raw.trim();
    if (!isSafeCustomRegex(trimmed)) continue;
    try {
      const re = new RegExp(trimmed, 'i');
      if (re.test(customSample)) {
        matched.push(`custom:${trimmed}`);
      }
    } catch {
      // Ignore malformed user regexes instead of breaking CI probing.
    }
  }
  return {
    isInfra: matched.length > 0,
    matchedPatterns: matched,
  };
}

/**
 * Normalize a failure locus so ephemeral details (timestamps, line/column numbers,
 * absolute runner checkout prefixes, temp paths) do not fragment identical failures.
 */
function normalizeLocus(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(
      /(^|[:>\s(])\/(?:home|Users|runner|workspace|github|tmp)\/[^\s:'"]*\//g,
      '$1',
    )
    .replace(/:\d+(?::\d+)?\b/g, '')
    .replace(/\(\d+,\d+\)/g, '')
    .replace(/\b0x[0-9a-f]{6,}\b/gi, '<hex>')
    .replace(/\s+/g, ' ')
    .slice(0, 180)
    .toLowerCase();
}

const LOCUS_EXTRACTORS: ReadonlyArray<(line: string) => string | null> = [
  // Vitest / Jest: "FAIL src/foo.test.ts > suite > test" or "FAIL src/foo.test.ts"
  // (a `❯` stack frame carries :line:col and must not win over the suite header)
  (line) => {
    if (/^\s*❯\s+\S+:\d+(?::\d+)?\s*$/.test(line)) return null;
    const m = /^\s*(?:FAIL|❯)\s+(\S+\.[A-Za-z0-9]+(?:\s+>\s+.+)?)\s*$/.exec(
      line,
    );
    return m ? `test:${m[1]!.trim()}` : null;
  },
  // Pytest: "FAILED tests/test_foo.py::test_bar"
  (line) => {
    const m = /^\s*FAILED\s+([^\s]+::[^\s]+)/.exec(line);
    return m ? `pytest:${m[1]}` : null;
  },
  // Go test: "--- FAIL: TestSomething (0.01s)"
  (line) => {
    const m = /^\s*---\s+FAIL:\s+([^\s(]+)/.exec(line);
    return m ? `gotest:${m[1]}` : null;
  },
  // Rust / Cargo test: "test module::case ... FAILED"
  (line) => {
    const m = /^\s*test\s+([A-Za-z0-9_:]+)\s+\.\.\.\s+FAILED\b/.exec(line);
    return m ? `cargo:${m[1]}` : null;
  },
  // Maven / JUnit: "[ERROR]   MyTest.testMethod:42 ..." or "[ERROR] Failures: MyTest"
  (line) => {
    const m =
      /\[ERROR\]\s+([A-Za-z0-9_$.]+#[A-Za-z0-9_$]+|[A-Za-z0-9_$.]+\.[A-Za-z0-9_$]+:\d+)/.exec(
        line,
      );
    return m ? `junit:${m[1]}` : null;
  },
  // TypeScript compiler: "src/file.ts(12,5): error TS2345: ..."
  (line) => {
    const m = /([^\s()]+\.[cm]?tsx?)\(\d+,\d+\):\s*error\s+(TS\d+)/.exec(line);
    return m ? `tsc:${m[1]}:${m[2]}` : null;
  },
];

const GENERIC_EXIT_ERROR_RE = /^Process completed with exit code \d+\.?$/i;

function extractGhErrorLocus(line: string): string | null {
  const m = /##\[error\](.+)$/.exec(line);
  if (!m) return null;
  const text = m[1]!.trim();
  // `tailJob` ends at the runner's generic exit-code annotation; it says
  // nothing about which failure occurred inside the job.
  if (GENERIC_EXIT_ERROR_RE.test(text)) return null;
  return `gh_error:${m[1]}`;
}

export function extractFailureLocus(
  logText: string,
  failedStepName: string,
): string {
  const lines = logText.split('\n').map((rawLine) => {
    // Strip optional job-name prefix from `tailJob` ("job name\tcontent")
    const tabIdx = rawLine.indexOf('\t');
    const content = tabIdx >= 0 ? rawLine.slice(tabIdx + 1) : rawLine;
    // Strip leading ISO timestamp if present (e.g., "2026-12-19T00:00:00.000Z ")
    return content.replace(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/,
      '',
    );
  });
  const scan = (includeGhError: boolean): string | null => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const cleaned = lines[i]!;
      for (const extract of LOCUS_EXTRACTORS) {
        const hit = extract(cleaned);
        if (hit) return hit;
      }
      if (includeGhError) {
        const hit = extractGhErrorLocus(cleaned);
        if (hit) return hit;
      }
    }
    return null;
  };
  const locus = scan(false) ?? scan(true);
  if (locus) return normalizeLocus(locus);
  const fallback = failedStepName.trim() || 'unknown_step';
  return normalizeLocus(`step:${fallback}`);
}

export function computeFailureSignature(input: {
  workflowName: string;
  jobName: string;
  locus: string;
}): FailureSignature {
  const wf = input.workflowName.trim().toLowerCase() || 'workflow';
  const job = input.jobName.trim().toLowerCase() || 'job';
  const locus = normalizeLocus(input.locus || 'unknown');
  const signatureKey = `${wf}::${job}::${locus}`;
  const sig12 = createHash('sha256')
    .update(signatureKey)
    .digest('hex')
    .slice(0, 12);
  return { signatureKey, sig12, locus };
}

export function formatAutofixCiMarker(input: {
  branch: string;
  sig12: string;
  runId: number;
}): string {
  const safeBranch = input.branch.replace(/\s+/g, '_');
  return `<!-- qwen-autofix-ci:${AUTOFIX_CI_MARKER_VERSION} branch=${safeBranch} sig=${input.sig12} run=${input.runId} -->`;
}

const MARKER_GLOBAL_RE =
  /<!--\s*qwen-autofix-ci:(v\d+)\s+branch=([^\s>]+)\s+sig=([0-9a-f]{8,16})(?:\s+run=(\d+))?\s*-->/gi;

export function stripAutofixCiMarkers(text: string): string {
  return text.replace(/<!--[^>\n]{0,300}qwen-autofix-ci[^>\n]{0,300}-->/gi, '');
}

/**
 * Parses the authoritative trailing `qwen-autofix-ci` marker from a PR body.
 * Matching the last marker prevents untrusted summary text earlier in the body
 * from spoofing signature or branch identity.
 */
export function parseAutofixCiMarker(
  body: string,
): ParsedAutofixCiMarker | null {
  let last: RegExpExecArray | null = null;
  MARKER_GLOBAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKER_GLOBAL_RE.exec(body)) !== null) {
    last = match;
  }
  if (!last) return null;
  const runId = last[4] ? Number.parseInt(last[4], 10) : null;
  return {
    version: last[1]!,
    branch: last[2]!,
    sig12: last[3]!.toLowerCase(),
    runId: runId !== null && Number.isSafeInteger(runId) ? runId : null,
  };
}

export function isAutofixCiPr(
  pr: Pick<CiOpenPr, 'headRefName' | 'body'>,
): boolean {
  if (parseAutofixCiMarker(pr.body) !== null) return true;
  return pr.headRefName.startsWith(AUTOFIX_CI_BRANCH_PREFIX);
}

export function extractSigFromPr(
  pr: Pick<CiOpenPr, 'headRefName' | 'body'>,
): string | null {
  const marker = parseAutofixCiMarker(pr.body);
  if (marker) return marker.sig12;
  if (pr.headRefName.startsWith(AUTOFIX_CI_BRANCH_PREFIX)) {
    const m = /^autofix-ci\/[a-z0-9._-]+-([0-9a-f]{8,12})-[0-9a-f]{7,}$/i.exec(
      pr.headRefName,
    );
    if (m) return m[1]!.toLowerCase();
  }
  return null;
}

export function prMatchesSignature(
  pr: Pick<CiOpenPr, 'headRefName' | 'body'>,
  sig12: string,
): boolean {
  const prSig = extractSigFromPr(pr);
  if (!prSig) return false;
  const target = sig12.toLowerCase();
  return (
    target === prSig || target.startsWith(prSig) || prSig.startsWith(target)
  );
}

/**
 * Simple linear-time glob matcher supporting `*`, `**`, and `?` over POSIX paths.
 * Avoids RegExp backtracking on untrusted file paths.
 */
export function matchGlobPath(filePath: string, pattern: string): boolean {
  const normFile = filePath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+/g, '/');
  const normPattern = pattern
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .replace(/\/+/g, '/');
  if (!normPattern) return false;

  const fileParts = normFile.split('/');
  const patParts = normPattern.split('/');

  const matchSegment = (seg: string, pat: string): boolean => {
    let si = 0;
    let pi = 0;
    let starIdx = -1;
    let matchIdx = 0;
    while (si < seg.length) {
      if (pi < pat.length && (pat[pi] === '?' || pat[pi] === seg[si])) {
        si++;
        pi++;
      } else if (pi < pat.length && pat[pi] === '*') {
        starIdx = pi;
        matchIdx = si;
        pi++;
      } else if (starIdx !== -1) {
        pi = starIdx + 1;
        matchIdx++;
        si = matchIdx;
      } else {
        return false;
      }
    }
    while (pi < pat.length && pat[pi] === '*') pi++;
    return pi === pat.length;
  };

  // Iterative DP over path segments to guarantee O(F * P) time.
  const rows = patParts.length + 1;
  const cols = fileParts.length + 1;
  const dp = new Uint8Array(rows * cols);
  dp[0] = 1;
  for (let p = 1; p <= patParts.length; p++) {
    if (patParts[p - 1] === '**') {
      dp[p * cols] = dp[(p - 1) * cols]!;
    }
  }
  for (let p = 1; p <= patParts.length; p++) {
    const pat = patParts[p - 1]!;
    for (let f = 1; f <= fileParts.length; f++) {
      if (pat === '**') {
        dp[p * cols + f] =
          dp[(p - 1) * cols + f]! || dp[p * cols + (f - 1)]! ? 1 : 0;
      } else if (matchSegment(fileParts[f - 1]!, pat)) {
        dp[p * cols + f] = dp[(p - 1) * cols + (f - 1)]!;
      }
    }
  }
  return dp[patParts.length * cols + fileParts.length] === 1;
}

const UNDER_TEST_DIR_RE = /(?:^|\/)(?:__tests__|tests?|specs?)\//i;

const ADDED_SKIP_PATTERNS: ReadonlyArray<{
  label: string;
  re: RegExp;
  matchesFile: (file: string) => boolean;
}> = [
  {
    label: 'js_ts_test_skip',
    re: /^\s*(?:it|test|describe)\.(?:skip|todo)\s*\(/,
    matchesFile: (file) =>
      /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file) ||
      UNDER_TEST_DIR_RE.test(file),
  },
  {
    label: 'js_ts_xtest_skip',
    re: /^\s*(?:xit|xtest|xdescribe)\s*\(/,
    matchesFile: (file) =>
      /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(file) ||
      UNDER_TEST_DIR_RE.test(file),
  },
  {
    label: 'pytest_skip',
    re: /^\s*(?:@pytest\.mark\.skip(?:if)?\b|pytest\.skip\s*\()/,
    matchesFile: (file) =>
      /(?:^|\/)test_[^/]+\.py$|_test\.py$/i.test(file) ||
      UNDER_TEST_DIR_RE.test(file),
  },
  {
    label: 'junit_disabled',
    re: /^\s*@(?:Disabled|Ignore)\b/,
    matchesFile: (file) =>
      /(?:Tests?|Spec)\.(?:java|kt|kts|scala)$/.test(file) ||
      /(?:^|\/)src\/test\//.test(file),
  },
  {
    label: 'rust_ignore',
    re: /^\s*#\[ignore(?:\s*=|\])/,
    matchesFile: (file) => file.endsWith('.rs'),
  },
  {
    label: 'go_t_skip',
    re: /^\s*t\.Skip(?:f|Now)?\s*\(/,
    matchesFile: (file) => /_test\.go$/.test(file),
  },
];

export function detectAddedTestSkips(unifiedDiff: string): string[] {
  const hits = new Set<string>();
  // `undefined` means a headerless diff (callers may pass a hunk alone);
  // once a `+++` header is seen, non-test files are skipped per language.
  let currentFile: string | null | undefined = undefined;
  for (const line of unifiedDiff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const raw = line.slice(4).trim();
      currentFile =
        raw === '/dev/null' ? null : raw.replace(/^b\//, '') || null;
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    if (currentFile === null) continue;
    const added = line.slice(1);
    if (/^\s*(?:\/\/|\/\*|\*)/.test(added)) continue;
    for (const { label, re, matchesFile } of ADDED_SKIP_PATTERNS) {
      if (currentFile !== undefined && !matchesFile(currentFile)) continue;
      if (re.test(added)) {
        hits.add(label);
      }
    }
  }
  return [...hits];
}

export function evaluateDiffGuardrails(
  input: DiffGuardrailInput,
): DiffGuardrailVerdict {
  const touchedProtected = input.files.filter((file) =>
    input.protectedPaths.some((glob) =>
      matchGlobPath(file.toLowerCase(), glob.toLowerCase()),
    ),
  );
  if (touchedProtected.length > 0) {
    return {
      ok: false,
      code: 'protected_path_touched',
      message: `Diff modifies protected path(s): ${touchedProtected.join(', ')}`,
    };
  }
  if (input.files.length > input.maxChangedFiles) {
    return {
      ok: false,
      code: 'diff_budget_exceeded',
      message: `Diff touches ${input.files.length} files, exceeding maxChangedFiles (${input.maxChangedFiles})`,
    };
  }
  const totalLines = input.additions + input.deletions;
  if (totalLines > input.maxNetLines) {
    return {
      ok: false,
      code: 'diff_budget_exceeded',
      message: `Diff changes ${totalLines} lines (+${input.additions}/-${input.deletions}), exceeding maxNetLines (${input.maxNetLines})`,
    };
  }
  if (!input.isRevert) {
    const skips = detectAddedTestSkips(input.patch);
    if (skips.length > 0) {
      return {
        ok: false,
        code: 'test_skip_detected',
        message: `Refusing to publish fix that adds skipped/disabled tests (${skips.join(', ')})`,
      };
    }
  }
  return { ok: true };
}
