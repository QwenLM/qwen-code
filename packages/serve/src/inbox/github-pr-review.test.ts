/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { checkReview } from './github-pr-review.js';

const run = {
  action: 'review' as const,
  repository: 'github.com/team/repo',
  prNumber: 42,
  sessionId: 'session',
  modelServiceId: 'flash',
  headSha: 'a'.repeat(40),
  baseSha: 'b'.repeat(40),
  baseRefName: 'release/1',
  baseRefOid: 'c'.repeat(40),
  publish: false as const,
};
const patch = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -3 +3 @@\n-old\n+new';
const finding = { path: 'a', line: 3, message: 'issue' };
const review = {
  headSha: run.headSha,
  baseSha: run.baseSha,
  verdict: 'findings',
  summary: 'result',
  findings: [finding],
};
const raw = JSON.stringify(review);
const clean = JSON.stringify({ ...review, verdict: 'clean', findings: [] });
const fence = (body: string) => `\`\`\`json\n${body}\n\`\`\``;

it('checks raw or uniquely fenced JSON and hashes the original report', () => {
  for (const report of [
    raw,
    `\uFEFF${raw}`,
    `\u00A0${raw}`,
    JSON.stringify({ ...review, summary: 'mentions ```json' }),
    fence(raw),
    fence(JSON.stringify({ ...review, summary: 'mentions ```json' })),
    fence(
      JSON.stringify({
        ...review,
        summary: 'quotes\n```ts\nconst x = 1;\n```',
      }),
    ),
    `Checked \`a\`.${fence(clean)}`,
    `Checked \`{x}\`.${fence(clean)}`,
    `Note {"path":"a"}.\n${fence(clean)}`,
    `{path, line, message} narration\n${fence(clean)}`,
    `{"path":"a"} narration\n${fence(clean)}`,
    `Checking the diff:\n\`\`\`ts\nconst x = 1;\n\`\`\`\n${fence(clean)}`,
    `Preamble:\n\`\`\`json\n{"path":"a"}\n\`\`\`\n${fence(clean)}`,
    fence(clean).replace('json', ' json'),
    `Result:\r\n${fence(raw).replaceAll('\n', '\r\n')}\r\n`,
  ]) {
    expect(checkReview(run, report, patch)).toMatchObject({
      checked: true,
      report,
      reportSha256: createHash('sha256').update(report).digest('hex'),
    });
  }
});

it('decodes C-quoted diff paths before matching findings', () => {
  for (const [path, headerPath] of [
    ['quote"file.txt', 'quote\\"file.txt'],
    ['tab\tfile.txt', 'tab\\tfile.txt'],
    ['space name.txt', 'space name.txt'],
  ] as const) {
    const quoted = headerPath.includes('\\');
    const diff = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ ${quoted ? `"b/${headerPath}"` : `b/${headerPath}\t`}\n@@ -0,0 +1 @@\n+new`;
    const report = JSON.stringify({
      ...review,
      findings: [{ ...finding, path, line: 1 }],
    });
    expect(checkReview(run, report, diff).checked).toBe(true);
  }
});

it('only accepts actual added lines, not context, deletions or header-like content', () => {
  const diff =
    'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -2,3 +2,3 @@\n context\n-old\n+++ b/b\n context\n@@ -9 +9,0 @@\n-gone';
  expect(checkReview(run, raw, diff).checked).toBe(true);
  for (const line of [2, 4, 9]) {
    const report = JSON.stringify({
      ...review,
      findings: [{ ...finding, line }],
    });
    expect(() => checkReview(run, report, diff)).toThrow('invalid_report');
  }
});

it('counts suppressed blank context rows inside hunks', () => {
  const diff =
    'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,6 +1,6 @@\n-old1\n+new1\n\n\n\n\n-old6\n+new6';
  expect(() => checkReview(run, raw, diff)).toThrow('invalid_report');
  const report = JSON.stringify({
    ...review,
    findings: [{ ...finding, line: 6 }],
  });
  expect(checkReview(run, report, diff).checked).toBe(true);
  expect(() =>
    checkReview(
      run,
      JSON.stringify({
        ...review,
        findings: [{ ...finding, line: 3 }],
      }),
      diff,
    ),
  ).toThrow('invalid_report');
});

it('does not switch files on an added line resembling a file header', () => {
  const diff =
    'diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -0,0 +1 @@\n+++ b/a\n@@ -2,0 +3 @@\n+new';
  expect(() => checkReview(run, raw, diff)).toThrow('invalid_report');
});

it('rejects multiple, conflicting, unlabelled or incomplete results', () => {
  for (const report of [
    raw + raw,
    fence(raw) + fence(raw),
    fence(clean) + fence(raw),
    `First: ${raw}\n${fence(clean)}`,
    `${raw}\n${fence(clean)}`,
    `Notes: { draft ${raw}\n${fence(clean)}`,
    `Notes: {" draft ${raw}\n${fence(clean)}`,
    `Notes: ${raw} {\n${fence(clean)}`,
    fence(clean) + raw,
    fence(raw + clean),
    fence(raw).replace('json', ''),
    fence(raw).slice(0, -1),
    fence(raw.slice(0, -1)),
    `Result: ${raw}`,
  ]) {
    expect(() => checkReview(run, report, patch)).toThrow();
  }
});

it('applies the same identity, summary, verdict and diff checks inside fences', () => {
  for (const override of [
    { headSha: run.baseSha },
    { baseSha: run.headSha },
    { summary: ' ' },
    { verdict: 'clean' },
    { findings: [{ ...finding, line: 4 }] },
    { findings: [{ ...finding, path: 'b' }] },
    { extra: true },
  ]) {
    const report = fence(JSON.stringify({ ...review, ...override }));
    expect(() => checkReview(run, report, patch)).toThrow();
  }
});

it('echoes the pinned raw-byte patch hash for non-UTF-8 patches', () => {
  const rawBytes = Buffer.from(
    'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -3 +3 @@\n-old caf\xe9\n+new caf\xe9',
    'latin1',
  );
  const decoded = rawBytes.toString('utf8');
  const rawHash = createHash('sha256').update(rawBytes).digest('hex');
  const decodedHash = createHash('sha256').update(decoded).digest('hex');
  expect(decoded).toContain('\ufffd');
  expect(rawHash).not.toBe(decodedHash);
  const request = {
    ...run,
    review: { report: raw, patch: decoded, patchSha256: rawHash },
  };
  expect(checkReview(request, raw, decoded).patchSha256).toBe(rawHash);
  expect(checkReview(run, raw, decoded, rawHash).patchSha256).toBe(rawHash);
  expect(checkReview(run, raw, decoded).patchSha256).toBe(decodedHash);
});
