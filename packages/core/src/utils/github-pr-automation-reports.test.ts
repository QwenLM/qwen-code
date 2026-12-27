/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

import { execFile } from 'node:child_process';
import {
  compilePrAutomationReportRules,
  extractPrAutomationReports,
  fetchGitHubPrAutomationReports,
  loadPrAutomationReportRulesFromWorkspace,
  validatePrAutomationReportRule,
  type PrAutomationReportRule,
} from './github-pr-automation-reports.js';

type ExecCallback = (
  error: Error | null,
  stdout: string,
  stderr: string,
) => void;

function mockExecOnce(result: {
  error?: Error | null;
  stdout?: string;
  stderr?: string;
}) {
  vi.mocked(execFile).mockImplementationOnce(((
    _file: string,
    _args: readonly string[] | undefined,
    _options: Record<string, unknown> | undefined,
    cb?: ExecCallback,
  ) => {
    const callback =
      typeof _options === 'function' ? (_options as ExecCallback) : cb;
    callback?.(result.error ?? null, result.stdout ?? '', result.stderr ?? '');
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}

function getLastCall() {
  const calls = vi.mocked(execFile).mock.calls;
  const last = calls[calls.length - 1]!;
  return {
    binary: last[0] as string,
    args: last[1] as string[],
    options: last[2] as {
      cwd?: string;
      env?: Record<string, string | undefined>;
      timeout?: number;
    },
  };
}

const FULL_SHA = 'a'.repeat(40);
const NEXT_SHA = 'b'.repeat(40);

const REVIEW_RULE: PrAutomationReportRule = {
  id: 'review-bot',
  name: 'Review Bot',
  source: 'bot_comment',
  authorLogins: ['review-bot[bot]'],
  markerPattern: '<!-- review-report:v1 -->',
  verdictPattern: 'Verdict:\\s*([a-z-]+)',
  headShaPattern: 'Head:\\s*([0-9a-f]{7,40})',
  summaryPattern: 'Summary:\\s*(.+)',
  statusMap: {
    'merge-ready': 'passed',
    'needs-changes': 'blocked',
    warning: 'warning',
    inconclusive: 'inconclusive',
    pending: 'pending',
  },
  findingsPatterns: {
    critical: 'Critical:\\s*(\\d+)',
    high: 'High:\\s*(\\d+)',
    suggestion: 'Suggestions?:\\s*(\\d+)',
  },
};

function reviewBody(lines: {
  verdict?: string;
  head?: string;
  summary?: string;
  critical?: number;
  high?: number;
  suggestions?: number;
}): string {
  const parts = ['<!-- review-report:v1 -->'];
  if (lines.verdict) parts.push(`Verdict: ${lines.verdict}`);
  if (lines.head) parts.push(`Head: ${lines.head}`);
  if (lines.summary) parts.push(`Summary: ${lines.summary}`);
  if (lines.critical !== undefined) parts.push(`Critical: ${lines.critical}`);
  if (lines.high !== undefined) parts.push(`High: ${lines.high}`);
  if (lines.suggestions !== undefined) {
    parts.push(`Suggestions: ${lines.suggestions}`);
  }
  return parts.join('\n');
}

describe('extractPrAutomationReports', () => {
  it('extracts generic check-run reports and maps every status bucket', () => {
    const reports = extractPrAutomationReports({
      currentHeadSha: FULL_SHA,
      checkRuns: [
        {
          name: 'build',
          status: 'completed',
          conclusion: 'success',
          title: 'Build passed',
          summary: 'All packages compiled.\nNo warnings.',
          detailsUrl: 'https://github.com/org/repo/runs/1',
          completedAt: '2026-12-17T10:00:00Z',
          author: 'GitHub Actions',
        },
        {
          name: 'lint',
          status: 'completed',
          conclusion: 'failure',
          title: 'Lint failed',
        },
        {
          name: 'required-review',
          status: 'completed',
          conclusion: 'action_required',
          title: 'Needs approval',
        },
        {
          name: 'timeout-check',
          status: 'completed',
          conclusion: 'timed_out',
          title: 'Timed out',
        },
        {
          name: 'neutral-check',
          status: 'completed',
          conclusion: 'neutral',
          title: 'Neutral result',
        },
        {
          name: 'skipped-check',
          status: 'completed',
          conclusion: 'skipped',
          title: 'Skipped',
        },
        {
          name: 'queued-check',
          status: 'queued',
          conclusion: undefined,
          title: 'Queued',
        },
        {
          name: 'running-check',
          status: 'in_progress',
          conclusion: undefined,
          title: 'Running',
        },
        {
          name: 'no-output-check',
          status: 'completed',
          conclusion: 'success',
        },
      ],
      comments: [],
    });

    const byId = new Map(reports.map((report) => [report.id, report]));
    expect([...byId.keys()].sort()).toEqual([
      'check:build',
      'check:lint',
      'check:neutral-check',
      'check:queued-check',
      'check:required-review',
      'check:running-check',
      'check:skipped-check',
      'check:timeout-check',
    ]);
    expect(byId.get('check:build')).toMatchObject({
      id: 'check:build',
      name: 'build',
      source: 'check_run',
      status: 'passed',
      verdict: 'success',
      summary: 'Build passed',
      body: 'All packages compiled.\nNo warnings.',
      updatedAt: '2026-12-17T10:00:00Z',
      url: 'https://github.com/org/repo/runs/1',
      author: 'GitHub Actions',
      isStale: false,
      currentHeadSha: FULL_SHA,
    });
    expect(byId.get('check:build')?.rawStatus).toBeUndefined();
    expect(byId.get('check:lint')?.status).toBe('blocked');
    expect(byId.get('check:required-review')?.status).toBe('blocked');
    expect(byId.get('check:timeout-check')?.status).toBe('blocked');
    expect(byId.get('check:neutral-check')?.status).toBe('inconclusive');
    expect(byId.get('check:skipped-check')?.status).toBe('inconclusive');
    expect(byId.get('check:queued-check')?.status).toBe('pending');
    expect(byId.get('check:running-check')?.status).toBe('pending');
    expect(byId.get('check:no-output-check')).toBeUndefined();
    // Blocked reports sort before passed reports.
    expect(reports[0]?.status).toBe('blocked');
    expect(reports[reports.length - 1]?.status).toBe('passed');
  });

  it('marks mismatched head SHAs stale while preserving rawStatus, and keeps short-SHA prefix matches fresh', () => {
    const reports = extractPrAutomationReports(
      {
        currentHeadSha: FULL_SHA,
        checkRuns: [
          {
            name: 'short-sha-check',
            status: 'completed',
            conclusion: 'success',
            title: 'Anchored to 8-char prefix',
            headSha: FULL_SHA.slice(0, 8),
          },
          {
            name: 'stale-check',
            status: 'completed',
            conclusion: 'failure',
            title: 'Anchored to an older commit',
            headSha: NEXT_SHA,
          },
          {
            name: 'full-stale-check',
            status: 'completed',
            conclusion: 'success',
            title: 'Older full SHA',
            headSha: FULL_SHA.toUpperCase(),
          },
        ],
        comments: [],
      },
      [
        {
          ...REVIEW_RULE,
          id: 'explicit-rule',
          name: 'Review Bot',
          statusMap: {
            passed: 'passed',
          },
        },
      ],
    );

    const byId = new Map(reports.map((report) => [report.id, report]));
    const shortSha = byId.get('check:short-sha-check');
    expect(shortSha?.isStale).toBe(false);
    expect(shortSha?.status).toBe('passed');
    expect(shortSha?.headSha).toBe(FULL_SHA.slice(0, 8));
    expect(shortSha?.currentHeadSha).toBe(FULL_SHA);

    const stale = byId.get('check:stale-check');
    expect(stale?.isStale).toBe(true);
    expect(stale?.status).toBe('stale');
    expect(stale?.rawStatus).toBe('blocked');
    expect(stale?.headSha).toBe(NEXT_SHA);
    expect(stale?.currentHeadSha).toBe(FULL_SHA);

    // Case-insensitive full SHA comparison stays fresh.
    const upper = byId.get('check:full-stale-check');
    expect(upper?.isStale).toBe(false);
    expect(upper?.status).toBe('passed');
  });

  it('deduplicates generic check runs by normalized name and keeps the latest', () => {
    const reports = extractPrAutomationReports({
      checkRuns: [
        {
          name: 'Unit Tests',
          status: 'completed',
          conclusion: 'failure',
          title: 'First attempt failed',
          completedAt: '2026-12-17T09:00:00Z',
        },
        {
          name: '  unit   tests ',
          status: 'completed',
          conclusion: 'success',
          title: 'Retry passed',
          completedAt: '2026-12-17T10:00:00Z',
        },
      ],
      comments: [],
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      id: 'check:unit tests',
      status: 'passed',
      summary: 'Retry passed',
      updatedAt: '2026-12-17T10:00:00Z',
    });
  });

  it('extracts declarative bot-comment reports with verdicts, findings, summaries, and stale detection', () => {
    const fresh = extractPrAutomationReports(
      {
        currentHeadSha: `${'abc1234'}${'c'.repeat(33)}`,
        checkRuns: [],
        comments: [
          {
            id: 501,
            author: 'Review-Bot[bot]',
            body: reviewBody({
              verdict: 'needs-changes',
              head: 'abc1234',
              summary: 'Two blocking issues found',
              critical: 1,
              high: 2,
              suggestions: 3,
            }),
            createdAt: '2026-12-17T09:00:00Z',
            updatedAt: '2026-12-17T09:30:00Z',
            url: 'https://github.com/org/repo/pull/7#issuecomment-501',
          },
        ],
      },
      [REVIEW_RULE],
    );
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).toEqual({
      id: 'rule:review-bot',
      name: 'Review Bot',
      source: 'bot_comment',
      status: 'blocked',
      verdict: 'needs-changes',
      summary: 'Two blocking issues found',
      findings: { critical: 1, high: 2, suggestion: 3 },
      headSha: 'abc1234',
      currentHeadSha: `${'abc1234'}${'c'.repeat(33)}`,
      isStale: false,
      updatedAt: '2026-12-17T09:30:00Z',
      url: 'https://github.com/org/repo/pull/7#issuecomment-501',
      author: 'Review-Bot[bot]',
      body: reviewBody({
        verdict: 'needs-changes',
        head: 'abc1234',
        summary: 'Two blocking issues found',
        critical: 1,
        high: 2,
        suggestions: 3,
      }),
    });

    const stale = extractPrAutomationReports(
      {
        currentHeadSha: `${'def5678'}${'d'.repeat(33)}`,
        checkRuns: [],
        comments: [
          {
            id: 501,
            author: 'review-bot',
            body: reviewBody({
              verdict: 'merge-ready',
              head: 'abc1234',
              summary: 'Looks good',
            }),
            createdAt: '2026-12-17T09:00:00Z',
          },
        ],
      },
      [REVIEW_RULE],
    );
    expect(stale[0]).toMatchObject({
      status: 'stale',
      rawStatus: 'passed',
      isStale: true,
      verdict: 'merge-ready',
      headSha: 'abc1234',
    });
  });

  it('ignores comments from other authors and non-matching markers', () => {
    const reports = extractPrAutomationReports(
      {
        checkRuns: [],
        comments: [
          {
            id: 1,
            author: 'human-reviewer',
            body: reviewBody({ verdict: 'needs-changes' }),
            createdAt: '2026-12-17T09:00:00Z',
          },
          {
            id: 2,
            author: 'review-bot',
            body: 'Just a normal comment without the marker',
            createdAt: '2026-12-17T09:00:01Z',
          },
        ],
      },
      [REVIEW_RULE],
    );
    expect(reports).toEqual([]);
  });

  it('picks the most recently updated matching comment, not the highest comment id', () => {
    const reports = extractPrAutomationReports(
      {
        checkRuns: [],
        comments: [
          {
            id: 100,
            author: 'review-bot[bot]',
            body: reviewBody({
              verdict: 'needs-changes',
              summary: 'Edited conclusion',
            }),
            createdAt: '2026-12-16T00:00:00Z',
            updatedAt: '2026-12-17T12:00:00Z',
          },
          {
            id: 200,
            author: 'review-bot[bot]',
            body: reviewBody({
              verdict: 'merge-ready',
              summary: 'Newer placeholder',
            }),
            createdAt: '2026-12-17T09:00:00Z',
            updatedAt: '2026-12-17T09:00:00Z',
          },
        ],
      },
      [REVIEW_RULE],
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      status: 'blocked',
      verdict: 'needs-changes',
      summary: 'Edited conclusion',
      updatedAt: '2026-12-17T12:00:00Z',
    });
  });

  it('uses createdAt when updatedAt is absent and ties break by numeric id then later index', () => {
    const byCreated = extractPrAutomationReports(
      {
        checkRuns: [],
        comments: [
          {
            id: 10,
            author: 'review-bot',
            body: reviewBody({ verdict: 'needs-changes' }),
            createdAt: '2026-12-16T00:00:00Z',
          },
          {
            id: 20,
            author: 'review-bot',
            body: reviewBody({ verdict: 'merge-ready' }),
            createdAt: '2026-12-17T00:00:00Z',
          },
        ],
      },
      [REVIEW_RULE],
    );
    expect(byCreated[0]?.verdict).toBe('merge-ready');

    const byId = extractPrAutomationReports(
      {
        checkRuns: [],
        comments: [
          {
            id: 300,
            author: 'review-bot',
            body: reviewBody({ verdict: 'merge-ready' }),
            createdAt: '2026-12-17T00:00:00Z',
          },
          {
            id: 200,
            author: 'review-bot',
            body: reviewBody({ verdict: 'needs-changes' }),
            createdAt: '2026-12-17T00:00:00Z',
          },
        ],
      },
      [REVIEW_RULE],
    );
    expect(byId[0]?.verdict).toBe('merge-ready');

    const byIndex = extractPrAutomationReports(
      {
        checkRuns: [],
        comments: [
          {
            author: 'review-bot',
            body: reviewBody({ verdict: 'needs-changes' }),
            createdAt: '2026-12-17T00:00:00Z',
          },
          {
            author: 'review-bot',
            body: reviewBody({ verdict: 'merge-ready' }),
            createdAt: '2026-12-17T00:00:00Z',
          },
        ],
      },
      [REVIEW_RULE],
    );
    expect(byIndex[0]?.verdict).toBe('merge-ready');
  });

  it('maps verdict tokens through statusMap case-insensitively and defaults unknown tokens to inconclusive', () => {
    const rule: PrAutomationReportRule = {
      id: 'status-map',
      name: 'Status Map Bot',
      source: 'bot_comment',
      markerPattern: 'MIGHTY-REPORT',
      verdictPattern: 'RESULT=([A-Za-z_ -]+)',
      statusMap: {
        'All Good': 'passed',
        'Fix Needed': 'blocked',
        'Look Here': 'warning',
        'Not Sure': 'inconclusive',
        'Hold On': 'pending',
      },
    };
    for (const [token, expected] of [
      ['all_good', 'passed'],
      ['FIX-NEEDED', 'blocked'],
      ['look here', 'warning'],
      ['not_sure', 'inconclusive'],
      ['hold-on', 'pending'],
      ['mystery', 'inconclusive'],
      ['constructor', 'inconclusive'],
    ] as const) {
      const reports = extractPrAutomationReports(
        {
          checkRuns: [],
          comments: [
            {
              id: 1,
              author: 'any-bot',
              body: `MIGHTY-REPORT\nRESULT=${token}`,
              createdAt: '2026-12-17T00:00:00Z',
            },
          ],
        },
        [rule],
      );
      expect(reports[0]?.status).toBe(expected);
    }
  });

  it('falls back to check conclusion when a check_run rule has no verdict pattern', () => {
    const rule: PrAutomationReportRule = {
      id: 'ci-check',
      name: 'CI Check',
      source: 'check_run',
      checkNamePattern: '^ci$',
    };
    const reports = extractPrAutomationReports(
      {
        checkRuns: [
          {
            name: 'ci',
            status: 'completed',
            conclusion: 'failure',
            title: 'CI failed',
          },
        ],
        comments: [],
      },
      [rule],
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      id: 'rule:ci-check',
      status: 'blocked',
      summary: 'CI failed',
    });
  });

  it('accepts 64-character SHA-256 head SHAs for stale detection', () => {
    const sha256Head =
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const otherSha256 =
      'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const check = {
      name: 'build',
      status: 'completed',
      conclusion: 'success',
      title: 'Build passed',
      summary: 'All good',
      headSha: sha256Head,
    };
    const fresh = extractPrAutomationReports({
      currentHeadSha: sha256Head,
      checkRuns: [check],
      comments: [],
    });
    expect(fresh[0]).toMatchObject({
      headSha: sha256Head,
      currentHeadSha: sha256Head,
      isStale: false,
      status: 'passed',
    });
    const stale = extractPrAutomationReports({
      currentHeadSha: otherSha256,
      checkRuns: [check],
      comments: [],
    });
    expect(stale[0]).toMatchObject({
      headSha: sha256Head,
      currentHeadSha: otherSha256,
      isStale: true,
      status: 'stale',
      rawStatus: 'passed',
    });
  });

  it('lets a configured check_run rule claim a check run without producing a generic duplicate', () => {
    const rule: PrAutomationReportRule = {
      id: 'verify-check',
      name: 'Verification Check',
      source: 'check_run',
      checkNamePattern: '^verify',
      markerPattern: 'verified',
      verdictPattern: 'result=([a-z-]+)',
      summaryPattern: 'summary:\\s*(.+)',
      statusMap: { 'merge-ready': 'passed' },
    };
    const reports = extractPrAutomationReports(
      {
        checkRuns: [
          {
            name: 'verify-pr',
            status: 'completed',
            conclusion: 'success',
            title: 'verified result=merge-ready',
            summary: 'summary: Everything looks good',
          },
        ],
        comments: [],
      },
      [rule],
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      id: 'rule:verify-check',
      name: 'Verification Check',
      source: 'check_run',
      status: 'passed',
      verdict: 'merge-ready',
      summary: 'Everything looks good',
    });
  });

  it('keeps only the latest check run when one configured check_run rule matches multiple runs', () => {
    const rule: PrAutomationReportRule = {
      id: 'verify-check',
      name: 'Verification Check',
      source: 'check_run',
      checkNamePattern: '^verify',
      markerPattern: 'verified',
      verdictPattern: 'result=([a-z-]+)',
      statusMap: { 'merge-ready': 'passed', 'needs-changes': 'blocked' },
    };
    const reports = extractPrAutomationReports(
      {
        checkRuns: [
          {
            name: 'verify-pr',
            status: 'completed',
            conclusion: 'failure',
            title: 'verified result=needs-changes',
            completedAt: '2026-12-17T09:00:00Z',
          },
          {
            name: 'verify-pr',
            status: 'completed',
            conclusion: 'success',
            title: 'verified result=merge-ready',
            completedAt: '2026-12-17T10:00:00Z',
          },
        ],
        comments: [],
      },
      [rule],
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      id: 'rule:verify-check',
      status: 'passed',
      verdict: 'merge-ready',
      updatedAt: '2026-12-17T10:00:00Z',
    });
  });

  it('caps reports at 20 after deterministic status ordering', () => {
    const checkRuns = Array.from({ length: 25 }, (_, index) => ({
      name: `check-${String(index).padStart(2, '0')}`,
      status: 'completed',
      conclusion: index === 24 ? 'failure' : 'success',
      title: `Result ${index}`,
    }));
    const reports = extractPrAutomationReports({ checkRuns, comments: [] });
    expect(reports).toHaveLength(20);
    expect(reports[0]).toMatchObject({
      id: 'check:check-24',
      status: 'blocked',
    });
  });

  it('sanitizes untrusted text, strips unsafe URLs, and bounds excerpts', () => {
    const reports = extractPrAutomationReports({
      checkRuns: [
        {
          name: 'bidi\u202ename',
          status: 'completed',
          conclusion: 'success',
          title: `title\u202e ${'x'.repeat(600)}`,
          summary: `line1\nline2 ${'y'.repeat(5000)}`,
          detailsUrl: 'javascript:alert(1)',
          author: 'bot\u0007',
        },
      ],
      comments: [],
    });
    expect(reports).toHaveLength(1);
    expect(reports[0]?.name).toBe('bidiname');
    expect(reports[0]?.summary?.length).toBeLessThanOrEqual(500);
    expect(reports[0]?.summary).not.toContain('\u202e');
    expect(reports[0]?.url).toBeUndefined();
    expect(reports[0]?.author).toBe('bot');
    expect(reports[0]?.body).toContain('line1\nline2');
    expect(reports[0]?.body?.length).toBeLessThanOrEqual(4000);
  });
});

describe('validatePrAutomationReportRule and compilePrAutomationReportRules', () => {
  it('normalizes author logins and status-map keys on valid rules', () => {
    const result = validatePrAutomationReportRule({
      id: 'rule-1',
      name: '  My Rule  ',
      source: 'bot_comment',
      authorLogins: [' review-bot[BOT] ', 'review-bot'],
      markerPattern: 'MARKER',
      statusMap: { 'Merge Ready': 'passed' },
    });
    expect(result).toEqual({
      ok: true,
      rule: {
        id: 'rule-1',
        name: 'My Rule',
        source: 'bot_comment',
        authorLogins: ['review-bot'],
        markerPattern: 'MARKER',
        statusMap: { 'merge-ready': 'passed' },
      },
    });
  });

  it('rejects invalid regexes, oversized patterns, and nested-quantifier ReDoS shapes without throwing', () => {
    const base = {
      id: 'rule',
      name: 'Rule',
      source: 'bot_comment',
      markerPattern: 'MARKER',
    };
    expect(
      validatePrAutomationReportRule({ ...base, verdictPattern: '(' }).ok,
    ).toBe(false);
    expect(
      validatePrAutomationReportRule({
        ...base,
        verdictPattern: 'a'.repeat(257),
      }),
    ).toEqual({
      ok: false,
      error: 'verdictPattern exceeds 256 characters.',
    });
    for (const unsafe of [
      '(a+)+',
      '(.*)*',
      '([^x]+)+',
      '(?:a{1,})+',
      '((a)+)+',
      '(a+){1,10}',
      '(a{2,5})+',
      '(a|aa)+',
      '(a|ab)+',
      '((a|aa))+',
      '(?:(a|aa))+',
      '(a{0}b|b)+',
      '(a{00}b|b)+',
      'a+a+a+a+a+a+b',
      'a?a?a?a?a?a?b',
      '(?:a+a+a+a+a+b)',
      'a+a{1}a+a{1}a+b',
      'a+(?:)a+(?:)a+b',
      'a+()a+()a+b',
      'a+(?=)a+(?=)a+b',
      'a+(?:a)a+(?:a)a+b',
      'a+b*a+b*a+c',
      'a+b?a+b?c',
      'a?b?a?b?c',
      'a+a{0}a+b',
      'a+b{0}a+b',
      '(a+)(a+)',
      'x(a+)(a+)y',
      '(.+)(.+)$',
      '(\\d+)(\\d+)$',
      '(a+)(a+)(a+)(a+)(a+)(a+)(a+)(a+)(a+)(a+)b',
      '(a+)a+',
      'a+(a)a+',
      'b+(a+)?b+x',
      '\\s*(.+)$',
      '\\s*(.+)b',
      '(a+)(b+)',
      'a+(b)a+',
      'b+(a+)?c+',
      '(a+)(b+)(a+)(b+)(a+)(b+)(a+)(b+)(a+)(b+)c',
      '(a|b)+(c|d)+(e|f)+(g|h)+x',
    ]) {
      const result = validatePrAutomationReportRule({
        ...base,
        verdictPattern: unsafe,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('unsafe');
    }
    expect(
      validatePrAutomationReportRule({
        ...base,
        verdictPattern: '^(foo|bar)-([a-z]+)$',
      }).ok,
    ).toBe(true);
    for (const safe of [
      '(?:\\d{4}-){3}([a-z]+)',
      '^((?:foo|bar)+)$',
      '^((a|b)+)$',
      '^((?:ab|cd)+)$',
      '^(a+b?c)$',
      '^(a+b+c)$',
      '^(v?\\d+\\.\\d+)$',
      '^(\\d+\\.\\d+\\.\\d+)$',
      'Summary: (.+)',
      'Summary:\\s*(.+)',
      'Verdict:\\s*(.+)',
      '^([a-z]+:[ \\t]*[a-z]+)$',
    ]) {
      expect(
        validatePrAutomationReportRule({ ...base, verdictPattern: safe }).ok,
      ).toBe(true);
    }
    for (const noCapture of [
      { verdictPattern: 'merge-ready' },
      { headShaPattern: '[0-9a-f]{40}' },
      { summaryPattern: 'Summary: .+' },
      { findingsPatterns: { critical: 'Critical: \\d+' } },
    ]) {
      const result = validatePrAutomationReportRule({
        ...base,
        ...noCapture,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('capturing group');
    }
  });

  it('rejects unanchored unbounded quantifiers while keeping literal-prefixed and anchored rules', () => {
    const base = { id: 'rule', name: 'Rule', source: 'bot_comment' };
    for (const unsafe of [
      'a+b',
      '\\d+x',
      '\\d+\\.\\d+',
      '\\w+\\s+passed',
      '\\d+[a-z]+',
      '[a-z]+[0-9]+',
      '(\\w+)\\s+(\\d+)\\s+passed',
      '(a+)(b+)(a+)(b+)(a+)(b+)x',
      '(a+)(b+)(a+)(b+)(a+)(b+)(a+)(b+)(a+)(b+)c',
      '(?:aaa)a+b',
      'a[a-z]+!',
      'x\\s*(.+)b',
      'x[]|a+b',
      'x[^]|a+b',
      'x[]|\\d+\\.\\d+',
      'x[]|(?:a+b)c',
      'x[]|a+b[z]',
      'x[]|\\d+x',
      '(x[]|a|aa)+b',
      '(x[^]|a|aa)+b',
      '(?:x[]|a|aa)+b',
      '(x[]|a)+b',
      '(x[^]|a)+b',
      '^(a+)\\1$',
      '^(a+)\\1b',
      '^(?<x>a+)\\k<x>$',
      '^(a+)(a+)\\2$',
    ]) {
      const result = validatePrAutomationReportRule({
        ...base,
        markerPattern: unsafe,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain('unsafe');
    }
    for (const safe of [
      '^\\d+[a-z]+$',
      '^a+b$',
      'Verdict:\\s*([a-z-]+)',
      'Summary:\\s*(.+)',
      'Verdict:\\s*(.+)',
      'Head:\\s*([0-9a-f]{7,40})',
      '(?:\\d{4}-){3}([a-z]+)',
      '(?:foo|bar)+',
      '^\\\\1$',
    ]) {
      expect(
        validatePrAutomationReportRule({ ...base, markerPattern: safe }).ok,
      ).toBe(true);
    }
    for (const capturing of ['x[](a)', 'x[^](a)']) {
      expect(
        validatePrAutomationReportRule({
          ...base,
          markerPattern: 'MARKER',
          verdictPattern: capturing,
        }).ok,
      ).toBe(true);
    }
    expect(
      validatePrAutomationReportRule({
        ...base,
        markerPattern: 'MARKER',
        verdictPattern: 'Verdict:\\s*([a-z-]+)',
        headShaPattern: 'Head:\\s*([0-9a-f]{7,40})',
        summaryPattern: 'Summary:\\s*(.+)',
      }).ok,
    ).toBe(true);
  });

  it('rejects missing required patterns, malformed status maps, findings keys, and author filters', () => {
    expect(
      validatePrAutomationReportRule({
        id: 'no-marker',
        name: 'No Marker',
        source: 'bot_comment',
      }),
    ).toEqual({
      ok: false,
      error: 'markerPattern is required for bot_comment rules.',
    });
    expect(
      validatePrAutomationReportRule({
        id: 'no-selector',
        name: 'No Selector',
        source: 'check_run',
      }),
    ).toEqual({
      ok: false,
      error: 'check_run rules require checkNamePattern or markerPattern.',
    });
    expect(
      validatePrAutomationReportRule({
        id: 'bad-status',
        name: 'Bad Status',
        source: 'bot_comment',
        markerPattern: 'MARKER',
        statusMap: { ok: 'stale' },
      }).ok,
    ).toBe(false);
    expect(
      validatePrAutomationReportRule({
        id: 'bad-findings',
        name: 'Bad Findings',
        source: 'bot_comment',
        markerPattern: 'MARKER',
        findingsPatterns: { blocker: 'Blocked:\\s*(\\d+)' },
      }).ok,
    ).toBe(false);
    expect(
      validatePrAutomationReportRule({
        id: 'bad-logins',
        name: 'Bad Logins',
        source: 'bot_comment',
        markerPattern: 'MARKER',
        authorLogins: 'review-bot',
      }).ok,
    ).toBe(false);
    expect(validatePrAutomationReportRule(null).ok).toBe(false);
    expect(
      validatePrAutomationReportRule({
        id: 'bad id!',
        name: 'Bad ID',
        source: 'bot_comment',
        markerPattern: 'MARKER',
      }).ok,
    ).toBe(false);
  });

  it('compiles rules fail-closed and warns on invalid and duplicate ids', () => {
    const compiled = compilePrAutomationReportRules([
      { ...REVIEW_RULE, id: 'first', name: 'First' },
      { ...REVIEW_RULE, id: 'first', name: 'Second' },
      { id: 'broken', name: 'Broken', source: 'bot_comment' },
      null,
    ]);
    expect(compiled.validRules).toEqual([
      expect.objectContaining({ id: 'first', name: 'Second' }),
    ]);
    expect(compiled.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Duplicate rule id "first"'),
        expect.stringContaining('Rule "broken" at index 2'),
        expect.stringContaining('Rule at index 3'),
      ]),
    );
  });
});

describe('loadPrAutomationReportRulesFromWorkspace', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-automation-rules-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeConfig(content: string): string {
    const dir = path.join(tmpDir, '.qwen');
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'pr-automation-reports.json');
    fs.writeFileSync(filePath, content, 'utf8');
    return filePath;
  }

  it('returns an empty result when the config file is absent', () => {
    expect(loadPrAutomationReportRulesFromWorkspace(tmpDir)).toEqual({
      rules: [],
      warnings: [],
    });
  });

  it('loads the checked-in repository rule and extracts a matching verify report', () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../..',
    );
    const loaded = loadPrAutomationReportRulesFromWorkspace(repoRoot);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.rules.map((rule) => rule.id)).toContain('qwen-triage-verify');

    const reports = extractPrAutomationReports(
      {
        currentHeadSha: FULL_SHA,
        checkRuns: [],
        comments: [
          {
            id: 42,
            author: 'qwen-code-review-bot[bot]',
            createdAt: '2026-12-17T10:00:00Z',
            updatedAt: '2026-12-17T10:05:00Z',
            url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-42',
            body: [
              '<!-- qwen-triage:verify -->',
              '<!-- qwen-triage:verify-run=7 -->',
              `<!-- qwen-triage:verify-head=${FULL_SHA} -->`,
              '<!-- qwen-triage:verify-verdict=passed:merge_ready -->',
              '',
              '**Sandboxed verification: ✅ passed — merge-ready (agent verdict)**',
            ].join('\n'),
          },
        ],
      },
      loaded.rules,
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      id: 'rule:qwen-triage-verify',
      source: 'bot_comment',
      status: 'passed',
      verdict: 'passed',
      headSha: FULL_SHA,
      isStale: false,
      sandboxedVerification: true,
    });
  });

  it('propagates the sandboxedVerification declaration and rejects invalid ones', () => {
    const base = {
      id: 'declared-verify',
      name: 'Declared verify',
      source: 'bot_comment',
      markerPattern: '<!-- declared:verify -->',
    };
    const declared = validatePrAutomationReportRule({
      ...base,
      sandboxedVerification: true,
    });
    expect(declared.ok).toBe(true);
    if (!declared.ok) throw new Error(declared.error);
    expect(declared.rule.sandboxedVerification).toBe(true);

    const reports = extractPrAutomationReports(
      {
        currentHeadSha: FULL_SHA,
        checkRuns: [],
        comments: [
          {
            id: 7,
            author: 'someone',
            createdAt: '2026-12-17T10:00:00Z',
            body: '<!-- declared:verify -->\nVerdict: passed',
          },
        ],
      },
      [declared.rule],
    );
    expect(reports[0]?.sandboxedVerification).toBe(true);

    const undeclared = validatePrAutomationReportRule(base);
    expect(undeclared.ok).toBe(true);
    if (!undeclared.ok) throw new Error(undeclared.error);
    expect(undeclared.rule.sandboxedVerification).toBeUndefined();

    expect(
      validatePrAutomationReportRule({ ...base, sandboxedVerification: 'yes' })
        .ok,
    ).toBe(false);
    expect(
      validatePrAutomationReportRule({
        ...base,
        source: 'check_run',
        checkNamePattern: 'verify',
        markerPattern: undefined,
        sandboxedVerification: true,
      }).ok,
    ).toBe(false);
  });

  it('loads rules from an array, from { rules }, and merges extra rules by id', () => {
    writeConfig(JSON.stringify([REVIEW_RULE]));
    const fromArray = loadPrAutomationReportRulesFromWorkspace(tmpDir);
    expect(fromArray.warnings).toEqual([]);
    expect(fromArray.rules).toEqual([
      expect.objectContaining({ id: 'review-bot' }),
    ]);

    writeConfig(
      JSON.stringify({
        rules: [
          {
            id: 'from-object',
            name: 'Object Rule',
            source: 'check_run',
            checkNamePattern: '^ci$',
          },
        ],
      }),
    );
    const fromObject = loadPrAutomationReportRulesFromWorkspace(tmpDir, [
      { ...REVIEW_RULE },
      {
        id: 'from-object',
        name: 'Overridden Object Rule',
        source: 'check_run',
        checkNamePattern: '^ci$',
      },
    ]);
    expect(fromObject.rules.map((rule) => rule.id)).toEqual([
      'from-object',
      'review-bot',
    ]);
    expect(
      fromObject.rules.find((rule) => rule.id === 'from-object')?.name,
    ).toBe('Overridden Object Rule');
    expect(
      fromObject.warnings.some((warning) =>
        warning.includes('Duplicate rule id "from-object"'),
      ),
    ).toBe(true);
  });

  it('ignores malformed JSON, wrong shapes, oversized files, and symlinks with warnings', () => {
    writeConfig('{ not json');
    const malformed = loadPrAutomationReportRulesFromWorkspace(tmpDir);
    expect(malformed.rules).toEqual([]);
    expect(malformed.warnings).toEqual([
      expect.stringContaining('invalid JSON'),
    ]);

    writeConfig(JSON.stringify({ notRules: [] }));
    const wrongShape = loadPrAutomationReportRulesFromWorkspace(tmpDir);
    expect(wrongShape.rules).toEqual([]);
    expect(wrongShape.warnings).toEqual([
      expect.stringContaining('expected an array of rules'),
    ]);

    const filePath = writeConfig(
      JSON.stringify([
        {
          id: 'only-one',
          name: 'Only One',
          source: 'check_run',
          checkNamePattern: '^ci$',
        },
      ]),
    );
    fs.writeFileSync(filePath, `[${' '.repeat(70 * 1024)}]`, 'utf8');
    const oversized = loadPrAutomationReportRulesFromWorkspace(tmpDir);
    expect(oversized.rules).toEqual([]);
    expect(oversized.warnings).toEqual([
      expect.stringContaining('exceeds 65536 bytes'),
    ]);

    const target = writeConfig(JSON.stringify([REVIEW_RULE]));
    const linkPath = path.join(
      tmpDir,
      '.qwen',
      'pr-automation-reports-link.json',
    );
    fs.symlinkSync(target, linkPath);
    fs.rmSync(target);
    fs.renameSync(linkPath, target);
    const symlinked = loadPrAutomationReportRulesFromWorkspace(tmpDir);
    expect(symlinked.rules).toEqual([]);
    expect(symlinked.warnings).toEqual([
      expect.stringContaining('refusing to follow a symlink'),
    ]);

    const configDir = path.join(tmpDir, '.qwen');
    fs.rmSync(configDir, { recursive: true, force: true });
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(
      path.join(outsideDir, 'pr-automation-reports.json'),
      JSON.stringify([REVIEW_RULE]),
      'utf8',
    );
    fs.symlinkSync(outsideDir, configDir);
    const symlinkedParent = loadPrAutomationReportRulesFromWorkspace(tmpDir);
    expect(symlinkedParent.rules).toEqual([]);
    expect(symlinkedParent.warnings).toEqual([
      expect.stringContaining('parent directory is not a regular directory'),
    ]);
  });
});

describe('fetchGitHubPrAutomationReports', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-pr-automation-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs one bounded GraphQL query and extracts check-run and comment reports', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              headRefOid: FULL_SHA,
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          nodes: [
                            {
                              __typename: 'CheckRun',
                              name: 'build',
                              status: 'COMPLETED',
                              conclusion: 'SUCCESS',
                              detailsUrl: 'https://github.com/o/r/runs/9',
                              completedAt: '2026-12-17T10:00:00Z',
                              title: 'Build passed',
                              summary: 'All good',
                              checkSuite: {
                                app: { name: 'GitHub Actions' },
                                commit: { oid: FULL_SHA },
                              },
                            },
                            {
                              __typename: 'StatusContext',
                              context: 'legacy-status',
                              state: 'SUCCESS',
                            },
                            {
                              __typename: 'CheckRun',
                              name: 'no-output',
                              status: 'COMPLETED',
                              conclusion: 'SUCCESS',
                              title: null,
                              summary: null,
                            },
                          ],
                        },
                      },
                    },
                  },
                ],
              },
              comments: {
                nodes: [
                  {
                    databaseId: 900,
                    author: { login: 'review-bot[bot]' },
                    body: reviewBody({
                      verdict: 'needs-changes',
                      head: FULL_SHA,
                      summary: 'Needs one fix',
                      critical: 1,
                    }),
                    createdAt: '2026-12-17T09:00:00Z',
                    updatedAt: '2026-12-17T09:05:00Z',
                    url: 'https://github.com/o/r/pull/42#issuecomment-900',
                  },
                ],
              },
            },
          },
        },
      }),
    });

    const result = await fetchGitHubPrAutomationReports(
      'https://github.com/org/repo/pull/42',
      tmpDir,
      { rules: [REVIEW_RULE], loadWorkspaceRules: false },
    );
    const call = getLastCall();
    expect(call.args.slice(0, 4)).toEqual([
      'api',
      'graphql',
      '--hostname',
      'github.com',
    ]);
    expect(call.args).toContain('owner=org');
    expect(call.args).toContain('repo=repo');
    expect(call.args).toContain('number=42');
    expect(call.args.some((arg) => arg.includes('statusCheckRollup'))).toBe(
      true,
    );
    expect(call.args.some((arg) => arg.includes('output {'))).toBe(false);
    expect(call.args.some((arg) => arg.includes('comments(last: 100)'))).toBe(
      true,
    );
    expect(call.args.some((arg) => arg.includes('comments(first: 100)'))).toBe(
      true,
    );
    expect(call.options.timeout).toBe(15_000);
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.warnings).toEqual([]);
      const byId = new Map(result.reports.map((report) => [report.id, report]));
      expect(byId.get('check:build')).toMatchObject({
        status: 'passed',
        verdict: 'success',
        summary: 'Build passed',
        author: 'GitHub Actions',
        headSha: FULL_SHA,
        isStale: false,
      });
      expect(byId.get('check:no-output')).toBeUndefined();
      expect(byId.get('rule:review-bot')).toMatchObject({
        status: 'blocked',
        verdict: 'needs-changes',
        findings: { critical: 1 },
        headSha: FULL_SHA,
        author: 'review-bot[bot]',
        url: 'https://github.com/o/r/pull/42#issuecomment-900',
      });
    }
  });

  it('merges early and recent comment pages without duplicates and surfaces GraphQL partial errors', async () => {
    mockExecOnce({
      stdout: JSON.stringify({
        errors: [{ message: 'Something nullable failed' }],
        data: {
          repository: {
            pullRequest: {
              headRefOid: FULL_SHA,
              commits: { nodes: [] },
              recentComments: {
                nodes: [
                  {
                    databaseId: 2,
                    author: { login: 'review-bot' },
                    body: reviewBody({ verdict: 'merge-ready' }),
                    createdAt: '2026-12-17T00:00:00Z',
                  },
                ],
              },
              earlyComments: {
                nodes: [
                  {
                    databaseId: 1,
                    author: { login: 'review-bot' },
                    body: reviewBody({ verdict: 'blocked' }),
                    createdAt: '2026-12-16T00:00:00Z',
                    updatedAt: '2026-12-17T01:00:00Z',
                  },
                  {
                    databaseId: 2,
                    author: { login: 'review-bot' },
                    body: reviewBody({ verdict: 'merge-ready' }),
                    createdAt: '2026-12-17T00:00:00Z',
                  },
                ],
              },
            },
          },
        },
      }),
    });
    const result = await fetchGitHubPrAutomationReports(
      'https://github.com/org/repo/pull/42',
      tmpDir,
      { rules: [REVIEW_RULE], loadWorkspaceRules: false },
    );
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.warnings).toEqual([
        expect.stringContaining('partial data'),
      ]);
      expect(result.reports).toHaveLength(1);
      expect(result.reports[0]?.status).toBe('blocked');
      expect(result.reports[0]?.updatedAt).toBe('2026-12-17T01:00:00Z');
    }
  });

  it('loads workspace rules by default and reports validation warnings', async () => {
    const dir = path.join(tmpDir, '.qwen');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'pr-automation-reports.json'),
      JSON.stringify([
        REVIEW_RULE,
        { id: 'bad', name: 'Bad', source: 'bot_comment' },
      ]),
      'utf8',
    );
    mockExecOnce({
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              headRefOid: FULL_SHA,
              commits: { nodes: [] },
              comments: {
                nodes: [
                  {
                    databaseId: 1,
                    author: { login: 'review-bot' },
                    body: reviewBody({ verdict: 'merge-ready' }),
                    createdAt: '2026-12-17T00:00:00Z',
                  },
                ],
              },
            },
          },
        },
      }),
    });
    const result = await fetchGitHubPrAutomationReports(
      'https://github.com/org/repo/pull/42',
      tmpDir,
    );
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') {
      expect(result.warnings).toEqual([expect.stringContaining('Rule "bad"')]);
      expect(result.reports).toHaveLength(1);
      expect(result.reports[0]?.status).toBe('passed');
    }
  });

  it('returns classified errors for invalid URLs, missing gh, and GraphQL failures', async () => {
    const invalid = await fetchGitHubPrAutomationReports(
      'https://github.com/org/repo/issues/42',
      tmpDir,
    );
    expect(invalid).toEqual({
      kind: 'error',
      reason: 'invalid_url',
      message: 'Invalid GitHub pull request URL',
    });
    expect(execFile).not.toHaveBeenCalled();

    const missingCwd = await fetchGitHubPrAutomationReports(
      'https://github.com/org/repo/pull/42',
      path.join(tmpDir, 'does-not-exist'),
    );
    expect(missingCwd.kind).toBe('error');
    if (missingCwd.kind === 'error') {
      expect(missingCwd.reason).toBe('failed');
      expect(missingCwd.message).toContain('does not exist');
    }

    mockExecOnce({
      error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }),
    });
    const unavailable = await fetchGitHubPrAutomationReports(
      'https://github.com/org/repo/pull/42',
      tmpDir,
      { loadWorkspaceRules: false },
    );
    expect(unavailable).toMatchObject({
      kind: 'error',
      reason: 'cli_unavailable',
    });

    mockExecOnce({
      error: Object.assign(new Error('gh exited 1'), {
        code: 1,
        stderr: 'gh: Could not resolve to a PullRequest with the number of 42.',
      }),
      stdout: JSON.stringify({
        errors: [
          {
            message:
              'Could not resolve to a PullRequest with the number of 42.',
          },
        ],
      }),
    });
    const notFound = await fetchGitHubPrAutomationReports(
      'https://github.com/org/repo/pull/42',
      tmpDir,
      { loadWorkspaceRules: false },
    );
    expect(notFound).toMatchObject({
      kind: 'error',
      reason: 'not_found',
      message: expect.stringContaining('Could not resolve'),
    });
  });
});

describe('production source genericity', () => {
  it('contains no repository-specific bot or marker names', () => {
    const source = fs.readFileSync(
      new URL('./github-pr-automation-reports.ts', import.meta.url),
      'utf8',
    );
    expect(source).not.toMatch(/qwen[-_]?code/i);
    expect(source).not.toMatch(/qwen[-_]?triage/i);
    expect(source).not.toMatch(/verify[-_]?verdict/i);
    expect(source).not.toMatch(/verify[-_]?head/i);
  });
});
