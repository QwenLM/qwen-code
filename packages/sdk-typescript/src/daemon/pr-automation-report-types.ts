/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type DaemonPrAutomationReportSource = 'check_run' | 'bot_comment';

export type DaemonPrAutomationReportStatus =
  | 'passed'
  | 'blocked'
  | 'warning'
  | 'inconclusive'
  | 'pending'
  | 'stale';

export type DaemonPrAutomationReportVerdictStatus = Exclude<
  DaemonPrAutomationReportStatus,
  'stale'
>;

export type DaemonPrAutomationFindingSeverity =
  | 'critical'
  | 'high'
  | 'medium'
  | 'low'
  | 'suggestion';

export interface DaemonPrAutomationReport {
  id: string;
  name: string;
  source: DaemonPrAutomationReportSource;
  status: DaemonPrAutomationReportStatus;
  rawStatus?: DaemonPrAutomationReportVerdictStatus;
  verdict?: string;
  summary?: string;
  findings?: Partial<Record<DaemonPrAutomationFindingSeverity, number>>;
  headSha?: string;
  currentHeadSha?: string;
  isStale: boolean;
  updatedAt?: string;
  url?: string;
  author?: string;
  body?: string;
  sandboxedVerification?: boolean;
}

export interface DaemonPrAutomationReportRule {
  id: string;
  name: string;
  source: DaemonPrAutomationReportSource;
  authorLogins?: string[];
  checkNamePattern?: string;
  markerPattern?: string;
  verdictPattern?: string;
  headShaPattern?: string;
  summaryPattern?: string;
  statusMap?: Record<string, DaemonPrAutomationReportVerdictStatus>;
  findingsPatterns?: Partial<Record<DaemonPrAutomationFindingSeverity, string>>;
  sandboxedVerification?: boolean;
}

const REPORT_SOURCES: readonly DaemonPrAutomationReportSource[] = [
  'check_run',
  'bot_comment',
];

const REPORT_STATUSES: readonly DaemonPrAutomationReportStatus[] = [
  'passed',
  'blocked',
  'warning',
  'inconclusive',
  'pending',
  'stale',
];

const FINDING_SEVERITIES: readonly DaemonPrAutomationFindingSeverity[] = [
  'critical',
  'high',
  'medium',
  'low',
  'suggestion',
];

const OPTIONAL_STRING_FIELDS = [
  'verdict',
  'summary',
  'headSha',
  'currentHeadSha',
  'updatedAt',
  'url',
  'author',
  'body',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReportSource(
  value: unknown,
): value is DaemonPrAutomationReportSource {
  return (
    typeof value === 'string' &&
    (REPORT_SOURCES as readonly string[]).includes(value)
  );
}

function isReportStatus(
  value: unknown,
): value is DaemonPrAutomationReportStatus {
  return (
    typeof value === 'string' &&
    (REPORT_STATUSES as readonly string[]).includes(value)
  );
}

function isValidFindings(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const severity of FINDING_SEVERITIES) {
    const count = value[severity];
    if (count === undefined) continue;
    if (
      typeof count !== 'number' ||
      !Number.isSafeInteger(count) ||
      count < 0
    ) {
      return false;
    }
  }
  return true;
}

export function isDaemonPrAutomationReport(
  value: unknown,
): value is DaemonPrAutomationReport {
  if (!isRecord(value)) return false;
  const id = value['id'];
  const name = value['name'];
  if (typeof id !== 'string' || id.length === 0) return false;
  if (typeof name !== 'string' || name.length === 0) return false;
  if (!isReportSource(value['source'])) return false;
  if (!isReportStatus(value['status'])) return false;
  if (typeof value['isStale'] !== 'boolean') return false;
  const rawStatus = value['rawStatus'];
  if (
    rawStatus !== undefined &&
    (!isReportStatus(rawStatus) || rawStatus === 'stale')
  ) {
    return false;
  }
  for (const field of OPTIONAL_STRING_FIELDS) {
    const fieldValue = value[field];
    if (fieldValue !== undefined && typeof fieldValue !== 'string') {
      return false;
    }
  }
  const findings = value['findings'];
  if (findings !== undefined && !isValidFindings(findings)) return false;
  const sandboxedVerification = value['sandboxedVerification'];
  if (
    sandboxedVerification !== undefined &&
    typeof sandboxedVerification !== 'boolean'
  ) {
    return false;
  }
  return true;
}
