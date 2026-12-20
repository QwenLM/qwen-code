/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isDaemonPrAutomationReport,
  type DaemonPrAutomationReport,
  type DaemonPrAutomationReportRule,
} from '../../src/daemon/pr-automation-report-types.js';

const VALID_REPORT: DaemonPrAutomationReport = {
  id: 'rule:review-bot',
  name: 'Review Bot',
  source: 'bot_comment',
  status: 'blocked',
  verdict: 'needs-changes',
  summary: 'One blocking finding',
  findings: { critical: 1, high: 2, suggestion: 0 },
  headSha: 'abc1234',
  currentHeadSha: 'a'.repeat(40),
  isStale: false,
  updatedAt: '2026-12-17T09:00:00Z',
  url: 'https://github.com/org/repo/pull/1#issuecomment-1',
  author: 'review-bot[bot]',
  body: 'Full report body',
};

const VALID_RULE: DaemonPrAutomationReportRule = {
  id: 'review-bot',
  name: 'Review Bot',
  source: 'bot_comment',
  authorLogins: ['review-bot'],
  markerPattern: 'MARKER',
  verdictPattern: 'Verdict:\\s*([a-z-]+)',
  headShaPattern: 'Head:\\s*([0-9a-f]{7,40})',
  summaryPattern: 'Summary:\\s*(.+)',
  statusMap: { 'merge-ready': 'passed', 'needs-changes': 'blocked' },
  findingsPatterns: { critical: 'Critical:\\s*(\\d+)' },
};

describe('isDaemonPrAutomationReport', () => {
  it('accepts valid reports in every status and with minimal fields', () => {
    expect(isDaemonPrAutomationReport(VALID_REPORT)).toBe(true);
    expect(VALID_RULE.id).toBe('review-bot');
    for (const status of [
      'passed',
      'blocked',
      'warning',
      'inconclusive',
      'pending',
      'stale',
    ] as const) {
      expect(
        isDaemonPrAutomationReport({
          ...VALID_REPORT,
          status,
        }),
      ).toBe(true);
    }
    expect(
      isDaemonPrAutomationReport({
        id: 'check:build',
        name: 'build',
        source: 'check_run',
        status: 'passed',
        isStale: false,
      }),
    ).toBe(true);
  });

  it('accepts stale reports carrying rawStatus and unknown extra fields', () => {
    expect(
      isDaemonPrAutomationReport({
        ...VALID_REPORT,
        status: 'stale',
        rawStatus: 'passed',
        extraField: 'ignored for forward compatibility',
        findings: { critical: 1, unknownSeverity: 2 },
      }),
    ).toBe(true);
  });

  it('accepts a boolean sandboxedVerification declaration and rejects other types', () => {
    expect(
      isDaemonPrAutomationReport({
        ...VALID_REPORT,
        sandboxedVerification: true,
      }),
    ).toBe(true);
    expect(
      isDaemonPrAutomationReport({
        ...VALID_REPORT,
        sandboxedVerification: false,
      }),
    ).toBe(true);
    for (const invalid of ['true', 1, null, {}]) {
      expect(
        isDaemonPrAutomationReport({
          ...VALID_REPORT,
          sandboxedVerification: invalid,
        }),
      ).toBe(false);
    }
  });

  it('rejects non-objects and missing or malformed required fields', () => {
    for (const invalid of [
      null,
      undefined,
      'report',
      42,
      [],
      {},
      { ...VALID_REPORT, id: undefined },
      { ...VALID_REPORT, id: '' },
      { ...VALID_REPORT, id: 7 },
      { ...VALID_REPORT, name: undefined },
      { ...VALID_REPORT, name: '' },
      { ...VALID_REPORT, source: 'webhook' },
      { ...VALID_REPORT, status: 'unknown' },
      { ...VALID_REPORT, isStale: 'false' },
    ]) {
      expect(isDaemonPrAutomationReport(invalid)).toBe(false);
    }
  });

  it('rejects malformed optional fields and findings counts', () => {
    expect(
      isDaemonPrAutomationReport({ ...VALID_REPORT, rawStatus: 'stale' }),
    ).toBe(false);
    expect(
      isDaemonPrAutomationReport({ ...VALID_REPORT, rawStatus: 'bogus' }),
    ).toBe(false);
    expect(isDaemonPrAutomationReport({ ...VALID_REPORT, verdict: 123 })).toBe(
      false,
    );
    expect(isDaemonPrAutomationReport({ ...VALID_REPORT, summary: null })).toBe(
      false,
    );
    expect(isDaemonPrAutomationReport({ ...VALID_REPORT, findings: [] })).toBe(
      false,
    );
    expect(
      isDaemonPrAutomationReport({
        ...VALID_REPORT,
        findings: { critical: -1 },
      }),
    ).toBe(false);
    expect(
      isDaemonPrAutomationReport({
        ...VALID_REPORT,
        findings: { critical: 1.5 },
      }),
    ).toBe(false);
    expect(
      isDaemonPrAutomationReport({
        ...VALID_REPORT,
        findings: { critical: '2' },
      }),
    ).toBe(false);
  });
});
