/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY,
  WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
  changeWorkspaceGitHubPrState,
  disableWorkspaceGitHubPrAutoMerge,
  dismissWorkspaceGitHubPrReview,
  enableWorkspaceGitHubPrAutoMerge,
  fetchWorkspaceGitHubPrDecision,
  getWorkspaceGitHubPrMergeInfo,
  listWorkspaceGitHubPrBlockingReviews,
  mergeWorkspaceGitHubPr,
  rerunWorkspaceGitHubPrFailedChecks,
  submitWorkspaceGitHubPrReview,
  updateWorkspaceGitHubPrBranch,
  updateWorkspaceGitHubPrLabels,
  type DaemonGitHubPrCheckItem,
  type DaemonGitHubPrDecision,
  type DaemonGitHubPrDecisionResponse,
  type DaemonGitHubPullRequestChecks,
  type DaemonGitHubPullRequestFile,
  type DaemonGitHubPullRequestFiles,
  type DaemonGitHubRepoPermission,
  type DaemonPrAutomationFindingSeverity,
  type DaemonPrAutomationReport,
  type DaemonSessionPrInfo,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  AlertCircleIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  Link2Icon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SearchIcon,
  ShieldCheckIcon,
  TagIcon,
  XCircleIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { getDaemonErrorCode } from '../../daemon/session/session-context';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { writeClipboardText } from '../../utils/clipboard';
import { timeAgo } from '../../utils/timeAgo';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import { SubmitPrReviewDialog } from '../dialogs/SubmitPrReviewDialog';
import { Markdown } from '../messages/Markdown';
import { DismissPrReviewDialog } from '../sidebar/DismissPrReviewDialog';
import { MergePrDialog } from '../sidebar/MergePrDialog';
import {
  extractPrActionErrorMessage,
  type SessionPrActionHandlers,
  type SessionPrMergeHandlers,
} from '../sidebar/session-pr-actions';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import { PrDiscussionTimeline } from './PrDiscussionTimeline';
import type {
  PrCreateCommentResult,
  PrDiscussionAddToChatPayload,
  PrDiscussionComment,
  PrDiscussionData,
  PrDiscussionResponse,
} from './pr-discussion-types.js';
import styles from './PrPanelView.module.css';

export type PrPanelSection = 'summary' | 'changes';

export interface PrPanelMetadata {
  title: string;
  state: DaemonGitHubPrDecision['state'];
  isDraft: boolean;
  checks: DaemonGitHubPullRequestChecks;
}

export interface PrPanelViewProps {
  workspaceCwd: string;
  prNumber: number;
  prUrl: string;
  repo?: string;
  initialTitle?: string;
  initialSection?: PrPanelSection;
  initialFragment?: string;
  gitCwd?: string;
  gitSessionId?: string;
  now?: number;
  onMetadataLoaded?: (meta: PrPanelMetadata) => void;
  onAddToChatText?: (text: string) => void;
  formatDiscussionAddToChat?: (
    prNumber: number,
    payload: PrDiscussionAddToChatPayload,
  ) => string;
  formatReportAddToChat?: (
    prNumber: number,
    report: DaemonPrAutomationReport,
  ) => string;
  formatFileAddToChat?: (
    prNumber: number,
    file: DaemonGitHubPullRequestFile,
  ) => string;
  discussionSupported?: boolean;
  fetchDiscussion?: (opts: {
    refresh?: boolean;
    before?: string;
    signal?: AbortSignal;
  }) => Promise<PrDiscussionResponse>;
  createComment?: (body: string) => Promise<PrCreateCommentResult>;
  onDecisionMutated?: () => void;
}

type FilesLoadState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'error'; cliUnavailable: boolean; detail: string | null }
  | { kind: 'ready'; data: DaemonGitHubPullRequestFiles };

type FileStatusKind = 'added' | 'deleted' | 'modified' | 'neutral';

const WRITE_PERMS = new Set<DaemonGitHubRepoPermission>([
  'admin',
  'maintain',
  'write',
]);
const TRIAGE_PERMS = new Set<DaemonGitHubRepoPermission>([
  'admin',
  'maintain',
  'write',
  'triage',
]);
const FINDING_ORDER: readonly DaemonPrAutomationFindingSeverity[] = [
  'critical',
  'high',
  'medium',
  'low',
  'suggestion',
];
const FILE_STATUS_META: Record<
  FileStatusKind,
  { symbol: string; labelKey: string; cls: string }
> = {
  added: {
    symbol: '+',
    labelKey: 'githubPrDetail.files.statusAdded',
    cls: styles.fileStatusAdded,
  },
  deleted: {
    symbol: '−',
    labelKey: 'githubPrDetail.files.statusDeleted',
    cls: styles.fileStatusDeleted,
  },
  modified: {
    symbol: '±',
    labelKey: 'githubPrDetail.files.statusModified',
    cls: styles.fileStatusModified,
  },
  neutral: {
    symbol: '•',
    labelKey: 'githubPrDetail.files.statusNeutral',
    cls: styles.fileStatusNeutral,
  },
};
const REPORT_TONES: Record<DaemonPrAutomationReport['status'], string> = {
  passed: styles.pillSuccess,
  blocked: styles.pillDanger,
  warning: styles.pillWarning,
  stale: styles.pillWarning,
  pending: styles.pillWarning,
  inconclusive: styles.pillNeutral,
};
const CHECK_RANKS: Record<DaemonGitHubPrCheckItem['status'], number> = {
  failing: 0,
  pending: 1,
  passing: 2,
  skipped: 3,
};
const CHECKS_TONES: Record<DaemonGitHubPullRequestChecks, string> = {
  failing: styles.pillDanger,
  pending: styles.pillWarning,
  passing: styles.pillSuccess,
  none: styles.pillNeutral,
};

function isSafeHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const p = new URL(url).protocol;
    return p === 'https:' || p === 'http:';
  } catch {
    return false;
  }
}

function classifyFileDelta(file: DaemonGitHubPullRequestFile): FileStatusKind {
  if (file.additions > 0 && file.deletions === 0) return 'added';
  if (file.additions === 0 && file.deletions > 0) return 'deleted';
  return file.additions > 0 && file.deletions > 0 ? 'modified' : 'neutral';
}

function daemonErrorMessage(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const body = (err as { body?: unknown }).body;
  const msg =
    body && typeof body === 'object'
      ? (body as { error?: unknown }).error
      : undefined;
  if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 240);
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim().slice(0, 240);
  }
  return null;
}

function mergeGatePillClass(
  status: DaemonGitHubPrDecision['mergeStateStatus'],
  mergeable: DaemonGitHubPrDecision['mergeable'],
): string {
  if (mergeable === 'conflicting' || status === 'dirty') {
    return styles.pillDanger;
  }
  if (status === 'clean') return styles.pillSuccess;
  if (status === 'behind' || status === 'blocked' || status === 'unstable') {
    return styles.pillWarning;
  }
  return styles.pillNeutral;
}

function quoteExcerpt(text: string, maxChars = 1200): string {
  const s = text.trim();
  const clipped = s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
  return clipped
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

function defaultFormatDiscussionAddToChat(
  prNumber: number,
  p: PrDiscussionAddToChatPayload,
): string {
  const loc = p.path
    ? p.line !== undefined
      ? `${p.path}:${p.line}`
      : p.path
    : 'review thread';
  const heading =
    p.kind === 'pr_body'
      ? `PR #${prNumber} description by @${p.author}:`
      : p.kind === 'review_thread'
        ? `PR #${prNumber} review thread on \`${loc}\` by @${p.author}:`
        : p.kind === 'review'
          ? `PR #${prNumber} review${p.state ? ` (${p.state})` : ''} by @${p.author}:`
          : `PR #${prNumber} comment by @${p.author}:`;
  return [
    heading,
    ...(p.commentUrl ? [p.commentUrl] : []),
    ...(p.body.trim() ? [quoteExcerpt(p.body)] : []),
  ].join('\n');
}

function defaultFormatReportAddToChat(
  prNumber: number,
  r: DaemonPrAutomationReport,
): string {
  const excerpt = r.summary?.trim()
    ? quoteExcerpt(r.summary, 600)
    : r.body?.trim()
      ? quoteExcerpt(r.body, 800)
      : '';
  return [
    `PR #${prNumber} automation report "${r.name}" — ${r.status}${r.verdict ? ` (${r.verdict})` : ''}`,
    ...(isSafeHttpUrl(r.url) ? [r.url] : []),
    ...(excerpt ? [excerpt] : []),
  ].join('\n');
}

function defaultFormatFileAddToChat(
  prNumber: number,
  file: DaemonGitHubPullRequestFile,
): string {
  return `PR #${prNumber} changed file: \`${file.path}\` (+${file.additions} / -${file.deletions})`;
}

function mergeCommentsById(
  older: readonly PrDiscussionComment[],
  existing: readonly PrDiscussionComment[],
): PrDiscussionComment[] {
  const seen = new Set<string>();
  const merged: PrDiscussionComment[] = [];
  for (const item of [...older, ...existing]) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

function computeActionFlags(
  decision: DaemonGitHubPrDecision | undefined,
  actionsSupported: boolean,
  rerunnableCount: number,
) {
  const isOpenOrDraft =
    decision !== undefined &&
    (decision.state === 'open' || decision.state === 'draft');
  const canWrite =
    decision !== undefined &&
    (WRITE_PERMS.has(decision.viewerPermission) ||
      decision.viewerCanMergeAsAdmin === true);
  const canTriage =
    decision !== undefined &&
    (TRIAGE_PERMS.has(decision.viewerPermission) || canWrite);
  const canChangeState =
    actionsSupported &&
    decision !== undefined &&
    canWrite &&
    decision.state !== 'merged';
  const canDismiss =
    actionsSupported &&
    isOpenOrDraft &&
    canWrite &&
    (decision?.blockingReviews.length ?? 0) > 0;
  const canUpdateBranch =
    actionsSupported &&
    isOpenOrDraft &&
    canWrite &&
    Boolean(decision?.headSha) &&
    decision?.mergeable !== 'conflicting';
  const canRerunCi =
    actionsSupported &&
    isOpenOrDraft &&
    canWrite &&
    Boolean(decision?.headSha) &&
    rerunnableCount > 0;
  const canEditLabels = actionsSupported && canTriage;
  const canConvertToDraft =
    canChangeState && isOpenOrDraft && !decision?.isDraft;
  const canClosePr = canChangeState && isOpenOrDraft;
  const canReopenPr = canChangeState && decision?.state === 'closed';
  return {
    isOpenOrDraft,
    canWrite,
    canSubmitReview:
      actionsSupported && isOpenOrDraft && Boolean(decision?.headSha),
    canMerge:
      actionsSupported &&
      decision?.state === 'open' &&
      !decision.isDraft &&
      canWrite,
    canMarkReadyPrimary:
      actionsSupported &&
      Boolean(decision?.isDraft) &&
      canWrite &&
      decision?.state !== 'merged',
    canDismiss,
    canUpdateBranch,
    canRerunCi,
    canEditLabels,
    canConvertToDraft,
    canClosePr,
    canReopenPr,
    hasOverflowActions:
      canDismiss ||
      canUpdateBranch ||
      canRerunCi ||
      canEditLabels ||
      canConvertToDraft ||
      canReopenPr ||
      canClosePr,
  };
}

function SafeExternalLink({
  href,
  className,
  ariaLabel,
  title,
  testId,
  children,
}: {
  href: string | undefined;
  className: string;
  ariaLabel?: string;
  title?: string;
  testId?: string;
  children: ReactNode;
}) {
  const openExternalLink = useExternalLinkOpener();
  if (!isSafeHttpUrl(href)) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={className}
      aria-label={ariaLabel}
      title={title}
      data-testid={testId}
      onClick={(e) => openExternalLink(e, href)}
    >
      {children}
    </a>
  );
}

function renderCheckIcon(status: DaemonGitHubPrCheckItem['status']) {
  if (status === 'failing') {
    return (
      <XCircleIcon
        size={14}
        className={styles.checkIconDanger}
        aria-hidden="true"
      />
    );
  }
  if (status === 'pending') {
    return (
      <ClockIcon
        size={14}
        className={styles.checkIconWarning}
        aria-hidden="true"
      />
    );
  }
  return (
    <CheckCircle2Icon
      size={14}
      className={styles.checkIconSuccess}
      aria-hidden="true"
    />
  );
}

function renderStateBadge(
  state: DaemonGitHubPrDecision['state'],
  isDraft: boolean | undefined,
  t: (k: string) => string,
) {
  if (state === 'merged') {
    return (
      <span
        className={`${styles.stateBadge} ${styles.stateMerged}`}
        data-testid="pr-panel-state"
      >
        <GitMergeIcon size={12} aria-hidden="true" />
        {t('githubPrDetail.state.merged')}
      </span>
    );
  }
  if (state === 'closed') {
    return (
      <span
        className={`${styles.stateBadge} ${styles.stateClosed}`}
        data-testid="pr-panel-state"
      >
        <GitPullRequestClosedIcon size={12} aria-hidden="true" />
        {t('githubPrDetail.state.closed')}
      </span>
    );
  }
  if (state === 'draft' || isDraft) {
    return (
      <span
        className={`${styles.stateBadge} ${styles.stateDraft}`}
        data-testid="pr-panel-state"
      >
        <GitPullRequestDraftIcon size={12} aria-hidden="true" />
        {t('githubPrDetail.state.draft')}
      </span>
    );
  }
  return (
    <span
      className={`${styles.stateBadge} ${styles.stateOpen}`}
      data-testid="pr-panel-state"
    >
      <GitPullRequestIcon size={12} aria-hidden="true" />
      {t('githubPrDetail.state.open')}
    </span>
  );
}

function PrPanelChecksDetails({
  decision,
  sortedChecks,
  canRerunCi,
  busyAction,
  onRerunFailedCi,
}: {
  decision: DaemonGitHubPrDecision;
  sortedChecks: readonly DaemonGitHubPrCheckItem[];
  canRerunCi: boolean;
  busyAction: string | null;
  onRerunFailedCi: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.sectionBox} data-testid="pr-panel-checks-list">
      <div className={styles.sectionBoxHeader}>
        <h4 className={styles.sectionTitle}>
          {t('prDecision.checks.heading')}
        </h4>
        <div className={styles.pillRow}>
          <span className={styles.sectionMeta}>
            {t('prDecision.checks.summary', {
              failing: decision.checks.failingCount,
              pending: decision.checks.pendingCount,
              passing: decision.checks.passingCount,
            })}
          </span>
          {canRerunCi && (
            <button
              type="button"
              className={styles.compactBtn}
              disabled={busyAction !== null}
              data-testid="pr-panel-checks-rerun-ci"
              onClick={onRerunFailedCi}
            >
              <RotateCwIcon size={12} aria-hidden="true" />
              {t(
                busyAction === 'rerun-ci'
                  ? 'prDecision.actions.rerunningCi'
                  : 'prDecision.actions.rerunCi',
              )}
            </button>
          )}
        </div>
      </div>

      {decision.checks.truncated && (
        <span className={styles.sectionMeta}>
          {t('prDecision.checks.truncated')}
        </span>
      )}

      {sortedChecks.length === 0 ? (
        <span className={styles.sectionMeta}>
          {t('prDecision.checks.empty')}
        </span>
      ) : (
        sortedChecks.map((check) => (
          <div
            key={`${check.workflowName ?? ''}:${check.name}:${check.jobId ?? ''}`}
            className={styles.checkRow}
            data-testid="pr-panel-check-row"
          >
            <div className={styles.checkNameWrap}>
              {renderCheckIcon(check.status)}
              <div>
                <div className={styles.checkName}>{check.name}</div>
                {check.workflowName && (
                  <div className={styles.checkWorkflow}>
                    {check.workflowName}
                  </div>
                )}
              </div>
            </div>
            <SafeExternalLink
              href={check.detailsUrl}
              className={styles.inlineLink}
            >
              {t('prDecision.checks.viewLogs')}
              <ExternalLinkIcon size={12} aria-hidden="true" />
            </SafeExternalLink>
          </div>
        ))
      )}
    </div>
  );
}

function PrPanelReportsSection({
  prNumber,
  reports,
  warnings,
  reportsError,
  expandedReportIds,
  onToggleReport,
  onAddToChatText,
  formatReportAddToChat,
}: {
  prNumber: number;
  reports: readonly DaemonPrAutomationReport[];
  warnings: readonly string[];
  reportsError?: string;
  expandedReportIds: ReadonlySet<string>;
  onToggleReport: (id: string) => void;
  onAddToChatText?: (text: string) => void;
  formatReportAddToChat?: (
    prNumber: number,
    report: DaemonPrAutomationReport,
  ) => string;
}) {
  const { t } = useI18n();
  return (
    <section
      className={styles.sectionBox}
      data-testid="pr-panel-automation-reports"
    >
      <h4 className={styles.sectionTitle}>{t('prDecision.reports.heading')}</h4>
      {warnings.length > 0 && (
        <div className={styles.sectionMeta}>
          {warnings.map((w, i) => (
            <div key={`${i}:${w}`}>{w}</div>
          ))}
        </div>
      )}
      {reportsError && reports.length === 0 && (
        <span className={styles.sectionMeta}>
          {t('prDecision.reports.error')}
        </span>
      )}
      <div className={styles.reportsList}>
        {reports.map((report) => {
          const expanded = expandedReportIds.has(report.id);
          const findings = FINDING_ORDER.filter(
            (sev) =>
              typeof report.findings?.[sev] === 'number' &&
              (report.findings[sev] ?? 0) > 0,
          );
          const fmt = formatReportAddToChat ?? defaultFormatReportAddToChat;
          return (
            <div
              key={report.id}
              className={styles.reportCard}
              data-testid={`pr-panel-report-${report.id}`}
            >
              <div className={styles.reportHeader}>
                <div className={styles.pillRow}>
                  <span
                    className={`${styles.pill} ${REPORT_TONES[report.status]}`}
                  >
                    {report.isStale && report.headSha
                      ? t('prDecision.reports.staleCommit', {
                          sha: report.headSha.slice(0, 7),
                        })
                      : t(`prDecision.reports.status.${report.status}`)}
                  </span>
                  <strong>{report.name}</strong>
                  {report.verdict && (
                    <code className={styles.monoCode}>{report.verdict}</code>
                  )}
                </div>
                <div className={styles.pillRow}>
                  {onAddToChatText && (
                    <button
                      type="button"
                      className={styles.compactBtn}
                      aria-label={t('prPanel.actions.addReportToChatAria', {
                        name: report.name,
                      })}
                      data-testid={`pr-panel-report-add-to-chat-${report.id}`}
                      onClick={() => onAddToChatText(fmt(prNumber, report))}
                    >
                      <MessageSquarePlusIcon size={12} aria-hidden="true" />
                      {t('prPanel.actions.addToChat')}
                    </button>
                  )}
                  {report.body && (
                    <button
                      type="button"
                      className={styles.compactBtn}
                      aria-expanded={expanded}
                      data-testid={`pr-panel-report-toggle-${report.id}`}
                      onClick={() => onToggleReport(report.id)}
                    >
                      {t(
                        expanded
                          ? 'prDecision.reports.hideBody'
                          : 'prDecision.reports.showBody',
                      )}
                    </button>
                  )}
                  <SafeExternalLink
                    href={report.url}
                    className={styles.inlineLink}
                    ariaLabel={t('prDecision.reports.openReportAria', {
                      name: report.name,
                    })}
                  >
                    <ExternalLinkIcon size={13} aria-hidden="true" />
                  </SafeExternalLink>
                </div>
              </div>
              {findings.length > 0 && (
                <div className={styles.pillRow}>
                  {findings.map((sev) => (
                    <span
                      key={sev}
                      className={`${styles.pill} ${sev === 'critical' || sev === 'high' ? styles.pillDanger : styles.pillWarning}`}
                    >
                      {t(`prDecision.reports.finding.${sev}`, {
                        count: report.findings?.[sev] ?? 0,
                      })}
                    </span>
                  ))}
                </div>
              )}
              {report.summary && (
                <p className={styles.reportSummary}>{report.summary}</p>
              )}
              {expanded && report.body && (
                <div
                  className={styles.reportBody}
                  data-testid={`pr-panel-report-body-${report.id}`}
                >
                  <Markdown content={report.body} />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function PrPanelChangesSection({
  prNumber,
  filesState,
  fileFilterQuery,
  onFileFilterChange,
  onRetry,
  onAddToChatText,
  formatFileAddToChat,
}: {
  prNumber: number;
  filesState: FilesLoadState;
  fileFilterQuery: string;
  onFileFilterChange: (value: string) => void;
  onRetry: () => void;
  onAddToChatText?: (text: string) => void;
  formatFileAddToChat?: (
    prNumber: number,
    file: DaemonGitHubPullRequestFile,
  ) => string;
}) {
  const { t } = useI18n();
  const hasHidden =
    filesState.kind === 'ready' && filesState.data.hiddenCount > 0;
  const query = fileFilterQuery.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      filesState.kind !== 'ready'
        ? []
        : !query
          ? filesState.data.files
          : filesState.data.files.filter((f) =>
              f.path.toLowerCase().includes(query),
            ),
    [filesState, query],
  );
  const fmtFile = formatFileAddToChat ?? defaultFormatFileAddToChat;

  return (
    <section className={styles.sectionBox} data-testid="pr-panel-changes-view">
      <div className={styles.sectionBoxHeader}>
        <h4 className={styles.sectionTitle}>
          {t('githubPrDetail.files.heading')}
        </h4>
        {filesState.kind === 'ready' && (
          <div
            className={styles.filesSummary}
            data-testid="pr-panel-files-summary"
          >
            <span>
              {t('githubPrDetail.files.count', {
                count:
                  filesState.data.files.length + filesState.data.hiddenCount,
              })}
            </span>
            <span className={styles.statAdded}>
              +{filesState.data.additions}
            </span>
            <span className={styles.statDeleted}>
              −{filesState.data.deletions}
            </span>
            {filesState.data.headSha && (
              <code
                className={styles.monoCode}
                title={t('githubPrDetail.headSha', {
                  sha: filesState.data.headSha,
                })}
                data-testid="pr-panel-files-head-sha"
              >
                {filesState.data.headSha.slice(0, 7)}
              </code>
            )}
          </div>
        )}
      </div>

      {(filesState.kind === 'idle' || filesState.kind === 'loading') && (
        <div
          className={styles.statusBox}
          role="status"
          data-testid="pr-panel-files-loading"
        >
          <span className={styles.spinner} aria-hidden="true" />
          {t('githubPrDetail.files.loading')}
        </div>
      )}

      {filesState.kind === 'unavailable' && (
        <div
          className={styles.statusBox}
          data-testid="pr-panel-files-unavailable"
        >
          {t('githubPrDetail.files.unavailable')}
        </div>
      )}

      {filesState.kind === 'error' && (
        <div
          className={styles.statusBox}
          role="alert"
          data-testid="pr-panel-files-error"
        >
          <AlertCircleIcon size={16} aria-hidden="true" />
          <span>
            {t(
              filesState.cliUnavailable
                ? 'githubPrs.cliUnavailable'
                : 'githubPrDetail.files.error',
            )}
          </span>
          {filesState.detail && (
            <p className={styles.statusErrorDetail}>{filesState.detail}</p>
          )}
          <button
            type="button"
            className={styles.compactBtn}
            data-testid="pr-panel-files-retry"
            onClick={onRetry}
          >
            <RefreshCwIcon size={13} aria-hidden="true" />
            {t('githubPrDetail.files.retry')}
          </button>
        </div>
      )}

      {filesState.kind === 'ready' && (
        <>
          {filesState.data.files.length === 0 ? (
            <div className={styles.statusBox}>
              {t('githubPrDetail.files.empty')}
            </div>
          ) : (
            <>
              <div className={styles.filterRow}>
                <div className={styles.filterInputWrap}>
                  <SearchIcon
                    size={14}
                    className={styles.filterIcon}
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    className={styles.filterInput}
                    value={fileFilterQuery}
                    onChange={(e) => onFileFilterChange(e.target.value)}
                    placeholder={t('githubPrDetail.files.filterPlaceholder')}
                    aria-label={t('githubPrDetail.files.filterAria')}
                    data-testid="pr-panel-file-filter"
                  />
                  {fileFilterQuery && (
                    <button
                      type="button"
                      className={styles.filterClearBtn}
                      aria-label={t('githubPrDetail.files.filterClear')}
                      onClick={() => onFileFilterChange('')}
                    >
                      <XIcon size={13} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {query && (
                  <span className={styles.sectionMeta}>
                    {t(
                      hasHidden
                        ? 'githubPrDetail.files.filterMatchesLoaded'
                        : 'githubPrDetail.files.filterMatches',
                      {
                        shown: filtered.length,
                        total: filesState.data.files.length,
                      },
                    )}
                  </span>
                )}
              </div>

              {filtered.length === 0 ? (
                <div className={styles.statusBox}>
                  {t(
                    hasHidden
                      ? 'githubPrDetail.files.filterNoMatchesLoaded'
                      : 'githubPrDetail.files.filterNoMatches',
                  )}
                </div>
              ) : (
                <div
                  className={styles.filesList}
                  data-testid="pr-panel-files-list"
                >
                  {filtered.map((file) => {
                    const meta = FILE_STATUS_META[classifyFileDelta(file)];
                    const label = t(meta.labelKey);
                    return (
                      <div
                        key={file.path}
                        className={styles.fileRow}
                        data-testid="pr-panel-file-row"
                      >
                        <span
                          className={`${styles.fileStatusBadge} ${meta.cls}`}
                          role="img"
                          aria-label={label}
                          title={label}
                        >
                          {meta.symbol}
                        </span>
                        <span className={styles.filePath}>{file.path}</span>
                        <span className={styles.fileDelta}>
                          <span className={styles.statAdded}>
                            +{file.additions}
                          </span>
                          <span className={styles.statDeleted}>
                            −{file.deletions}
                          </span>
                        </span>
                        {onAddToChatText && (
                          <button
                            type="button"
                            className={styles.iconBtn}
                            aria-label={t('prPanel.actions.addFileToChatAria', {
                              path: file.path,
                            })}
                            title={t('prPanel.actions.addToChat')}
                            data-testid="pr-panel-file-add-to-chat"
                            onClick={() =>
                              onAddToChatText(fmtFile(prNumber, file))
                            }
                          >
                            <MessageSquarePlusIcon
                              size={14}
                              aria-hidden="true"
                            />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {filesState.data.hiddenCount > 0 && (
            <div
              className={styles.truncationNote}
              data-testid="pr-panel-files-truncated"
            >
              {t('githubPrDetail.files.truncated', {
                count: filesState.data.hiddenCount,
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function PrPanelView({
  workspaceCwd,
  prNumber,
  prUrl,
  repo,
  initialTitle,
  initialSection = 'summary',
  initialFragment,
  gitCwd,
  gitSessionId,
  now,
  onMetadataLoaded,
  onAddToChatText,
  formatDiscussionAddToChat,
  formatReportAddToChat,
  formatFileAddToChat,
  discussionSupported = false,
  fetchDiscussion,
  createComment,
  onDecisionMutated,
}: PrPanelViewProps) {
  const { client, capabilities } = useWorkspace();
  const { t, language } = useI18n();
  const [linkCopied, flashLinkCopied] = useCopiedFlash();

  const decisionSupported =
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
    ) === true;
  const actionsSupported =
    capabilities?.features?.includes(WORKSPACE_GITHUB_PR_ACTIONS_CAPABILITY) ===
    true;

  const [tickNow, setTickNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (now !== undefined) return;
    const timer = window.setInterval(
      () => setTickNow(Math.floor(Date.now() / 1000)),
      60_000,
    );
    return () => window.clearInterval(timer);
  }, [now]);
  const effectiveNow = now ?? tickNow;

  const [activeSection, setActiveSection] =
    useState<PrPanelSection>(initialSection);
  const [decisionResponse, setDecisionResponse] =
    useState<DaemonGitHubPrDecisionResponse | null>(null);
  const [decisionLoading, setDecisionLoading] = useState(decisionSupported);
  const [refreshing, setRefreshing] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [discussion, setDiscussion] = useState<PrDiscussionData | null>(null);
  const [discussionLoading, setDiscussionLoading] = useState(false);
  const [discussionError, setDiscussionError] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [filesState, setFilesState] = useState<FilesLoadState>({
    kind: 'idle',
  });
  const [fileFilterQuery, setFileFilterQuery] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [dismissDialogOpen, setDismissDialogOpen] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const [labelsEditorOpen, setLabelsEditorOpen] = useState(false);
  const [newLabelInput, setNewLabelInput] = useState('');
  const [checksOpen, setChecksOpen] = useState(false);
  const [expandedReportIds, setExpandedReportIds] = useState<Set<string>>(
    () => new Set(),
  );

  const decisionGenRef = useRef(0);
  const decisionAbortRef = useRef<AbortController | null>(null);
  const discussionGenRef = useRef(0);
  const discussionAbortRef = useRef<AbortController | null>(null);
  const olderAbortRef = useRef<AbortController | null>(null);
  const loadingOlderRef = useRef(false);
  const filesGenRef = useRef(0);
  const aliveRef = useRef(true);
  const clientRef = useRef(client);
  clientRef.current = client;
  const onMetadataLoadedRef = useRef(onMetadataLoaded);
  onMetadataLoadedRef.current = onMetadataLoaded;
  const onDecisionMutatedRef = useRef(onDecisionMutated);
  onDecisionMutatedRef.current = onDecisionMutated;
  const fetchDiscussionRef = useRef(fetchDiscussion);
  fetchDiscussionRef.current = fetchDiscussion;

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  const selector = useMemo(
    () => ({
      ...(gitCwd ? { cwd: gitCwd } : {}),
      ...(gitSessionId ? { sessionId: gitSessionId } : {}),
    }),
    [gitCwd, gitSessionId],
  );

  const loadDecision = useCallback(
    async (refresh: boolean) => {
      if (!decisionSupported) {
        setDecisionLoading(false);
        setRefreshing(false);
        return;
      }
      decisionAbortRef.current?.abort();
      const controller = new AbortController();
      decisionAbortRef.current = controller;
      const gen = ++decisionGenRef.current;
      if (refresh) setRefreshing(true);
      else setDecisionLoading(true);
      setDecisionError(null);
      try {
        const data = await fetchWorkspaceGitHubPrDecision(
          clientRef.current,
          workspaceCwd,
          prNumber,
          { ...selector, refresh, signal: controller.signal },
        );
        if (controller.signal.aborted || decisionGenRef.current !== gen) return;
        setDecisionResponse(data);
        onMetadataLoadedRef.current?.({
          title: data.decision.title,
          state: data.decision.state,
          isDraft: data.decision.isDraft,
          checks: data.decision.checks.overall,
        });
      } catch (err) {
        if (controller.signal.aborted || decisionGenRef.current !== gen) return;
        setDecisionError(extractPrActionErrorMessage(err));
      } finally {
        if (decisionGenRef.current === gen && aliveRef.current) {
          setDecisionLoading(false);
          setRefreshing(false);
        }
      }
    },
    [decisionSupported, workspaceCwd, prNumber, selector],
  );

  const hasDiscussionFetcher = Boolean(fetchDiscussion);
  const loadDiscussion = useCallback(
    async (refresh: boolean) => {
      const fetcher = fetchDiscussionRef.current;
      if (!discussionSupported || !hasDiscussionFetcher || !fetcher) {
        setDiscussionLoading(false);
        return;
      }
      discussionAbortRef.current?.abort();
      const controller = new AbortController();
      discussionAbortRef.current = controller;
      const gen = ++discussionGenRef.current;
      setDiscussionLoading(true);
      setDiscussionError(null);
      try {
        const res = await fetcher({ refresh, signal: controller.signal });
        if (controller.signal.aborted || discussionGenRef.current !== gen) {
          return;
        }
        setDiscussion(res.discussion);
      } catch (err) {
        if (controller.signal.aborted || discussionGenRef.current !== gen) {
          return;
        }
        setDiscussionError(extractPrActionErrorMessage(err));
      } finally {
        if (discussionGenRef.current === gen && aliveRef.current) {
          setDiscussionLoading(false);
        }
      }
    },
    [discussionSupported, hasDiscussionFetcher],
  );

  const loadFiles = useCallback(async () => {
    const gen = ++filesGenRef.current;
    setFilesState({ kind: 'loading' });
    try {
      const res = await clientRef.current
        .workspaceByCwd(workspaceCwd)
        .workspaceGitHubPullRequestFiles(prNumber, gitCwd, gitSessionId);
      if (filesGenRef.current !== gen || !aliveRef.current) return;
      setFilesState(
        res.available ? { kind: 'ready', data: res } : { kind: 'unavailable' },
      );
    } catch (err) {
      if (filesGenRef.current !== gen || !aliveRef.current) return;
      const cliUnavailable =
        getDaemonErrorCode(err) === 'github_cli_unavailable';
      setFilesState({
        kind: 'error',
        cliUnavailable,
        detail: cliUnavailable ? null : daemonErrorMessage(err),
      });
    }
  }, [workspaceCwd, prNumber, gitCwd, gitSessionId]);

  useEffect(() => {
    setActiveSection(initialSection);
  }, [initialSection, prNumber, workspaceCwd]);

  useEffect(() => {
    if (initialFragment?.trim()) setActiveSection('summary');
  }, [initialFragment]);

  useEffect(() => {
    filesGenRef.current += 1;
    olderAbortRef.current?.abort();
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    setDecisionResponse(null);
    setDecisionError(null);
    setDiscussion(null);
    setDiscussionError(null);
    setFilesState({ kind: 'idle' });
    setFileFilterQuery('');
    setFeedback(null);
    setConfirmCloseOpen(false);
    setLabelsEditorOpen(false);
    setNewLabelInput('');
    setChecksOpen(false);
    setExpandedReportIds(new Set());
    void loadDecision(false);
    void loadDiscussion(false);
    return () => {
      decisionAbortRef.current?.abort();
      discussionAbortRef.current?.abort();
      olderAbortRef.current?.abort();
    };
  }, [loadDecision, loadDiscussion]);

  useEffect(() => {
    if (activeSection === 'changes' && filesState.kind === 'idle') {
      void loadFiles();
    }
  }, [activeSection, filesState.kind, loadFiles]);

  const handleLoadOlderComments = useCallback(() => {
    const fetcher = fetchDiscussionRef.current;
    if (
      !discussionSupported ||
      !fetcher ||
      !discussion?.commentsHasMore ||
      !discussion.commentsBeforeCursor ||
      loadingOlderRef.current
    ) {
      return;
    }
    olderAbortRef.current?.abort();
    const controller = new AbortController();
    olderAbortRef.current = controller;
    const gen = discussionGenRef.current;
    loadingOlderRef.current = true;
    setLoadingOlder(true);
    setDiscussionError(null);
    void fetcher({
      before: discussion.commentsBeforeCursor,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted || discussionGenRef.current !== gen) {
          return;
        }
        setDiscussion((prev) =>
          prev
            ? {
                ...prev,
                comments: mergeCommentsById(
                  res.discussion.comments,
                  prev.comments,
                ),
                commentsHasMore: res.discussion.commentsHasMore,
                commentsBeforeCursor: res.discussion.commentsBeforeCursor,
                commentsTotalCount:
                  res.discussion.commentsTotalCount ?? prev.commentsTotalCount,
              }
            : res.discussion,
        );
      })
      .catch((err) => {
        if (controller.signal.aborted || discussionGenRef.current !== gen) {
          return;
        }
        setDiscussionError(extractPrActionErrorMessage(err));
      })
      .finally(() => {
        if (discussionGenRef.current === gen && aliveRef.current) {
          loadingOlderRef.current = false;
          setLoadingOlder(false);
        }
      });
  }, [discussionSupported, discussion]);

  const handleCreateComment = useCallback(
    async (body: string) => {
      if (!createComment) return;
      const result = await createComment(body);
      if (!aliveRef.current) return;
      const appended: PrDiscussionComment = {
        ...result.comment,
        kind: 'issue_comment',
      };
      let hadDiscussion = false;
      setDiscussion((prev) => {
        if (!prev) return prev;
        hadDiscussion = true;
        return {
          ...prev,
          comments: mergeCommentsById(prev.comments, [appended]),
          commentsTotalCount:
            prev.commentsTotalCount !== undefined
              ? prev.commentsTotalCount + 1
              : undefined,
        };
      });
      if (!hadDiscussion && fetchDiscussionRef.current) {
        void loadDiscussion(true);
      }
      onDecisionMutatedRef.current?.();
    },
    [createComment, loadDiscussion],
  );

  const handleRefreshAll = useCallback(() => {
    void loadDecision(true);
    void loadDiscussion(true);
    if (activeSection === 'changes') void loadFiles();
    else if (filesState.kind !== 'idle') setFilesState({ kind: 'idle' });
  }, [activeSection, filesState.kind, loadDecision, loadDiscussion, loadFiles]);

  const decision = decisionResponse?.decision;
  const effectivePrUrl = decision?.url || prUrl;
  const safePrUrl = isSafeHttpUrl(effectivePrUrl) ? effectivePrUrl : undefined;
  const effectiveTitle =
    decision?.title || discussion?.title || initialTitle || `#${prNumber}`;
  const effectiveState = decision?.state ?? 'open';
  const effectiveAuthor = decision?.author || discussion?.author || '';

  const dialogPr = useMemo<DaemonSessionPrInfo | null>(
    () =>
      decision
        ? {
            number: decision.number,
            url: effectivePrUrl,
            state: decision.state === 'draft' ? 'open' : decision.state,
            headRefName: decision.headRefName ?? '',
            baseRefName: decision.baseRefName,
          }
        : null,
    [effectivePrUrl, decision],
  );

  const handleAfterMutation = useCallback(
    (resultText?: string, kind: 'success' | 'error' = 'success') => {
      if (resultText) setFeedback({ kind, text: resultText });
      setConfirmCloseOpen(false);
      onDecisionMutatedRef.current?.();
      void loadDecision(true);
      if (discussionSupported && fetchDiscussionRef.current) {
        void loadDiscussion(true);
      }
    },
    [discussionSupported, loadDecision, loadDiscussion],
  );

  const mergeHandlers = useMemo<SessionPrMergeHandlers>(
    () => ({
      getMergeInfo: () =>
        getWorkspaceGitHubPrMergeInfo(client, workspaceCwd, prNumber, selector),
      merge: (_p, opts) =>
        mergeWorkspaceGitHubPr(client, workspaceCwd, prNumber, opts, selector),
      enableAutoMerge: (_p, opts) =>
        enableWorkspaceGitHubPrAutoMerge(
          client,
          workspaceCwd,
          prNumber,
          opts,
          selector,
        ),
      disableAutoMerge: () =>
        disableWorkspaceGitHubPrAutoMerge(
          client,
          workspaceCwd,
          prNumber,
          selector,
        ),
    }),
    [client, workspaceCwd, prNumber, selector],
  );

  const dismissHandlers = useMemo<
    Pick<
      Required<SessionPrActionHandlers>,
      'listBlockingReviews' | 'dismissReview'
    >
  >(
    () => ({
      listBlockingReviews: () =>
        listWorkspaceGitHubPrBlockingReviews(
          client,
          workspaceCwd,
          prNumber,
          selector,
        ),
      dismissReview: (_p, reviewId, message) =>
        dismissWorkspaceGitHubPrReview(
          client,
          workspaceCwd,
          prNumber,
          reviewId,
          { message },
          selector,
        ),
    }),
    [client, workspaceCwd, prNumber, selector],
  );

  const runDirectAction = async (
    actionKey: string,
    fn: () => Promise<string | { text: string; kind: 'success' | 'error' }>,
  ) => {
    if (busyAction !== null) return;
    setBusyAction(actionKey);
    setFeedback(null);
    try {
      const result = await fn();
      if (typeof result === 'string') handleAfterMutation(result);
      else handleAfterMutation(result.text, result.kind);
    } catch (err) {
      setFeedback({
        kind: 'error',
        text:
          extractPrActionErrorMessage(err) || t('prDecision.actions.failed'),
      });
    } finally {
      if (aliveRef.current) setBusyAction(null);
    }
  };

  const runStateAction = (action: 'ready' | 'draft' | 'close' | 'reopen') =>
    void runDirectAction(`state:${action}`, async () => {
      await changeWorkspaceGitHubPrState(
        client,
        workspaceCwd,
        prNumber,
        { action },
        selector,
      );
      return t('prDecision.actions.stateUpdated');
    });

  const handleUpdateBranch = () => {
    if (!decision?.headSha) return;
    const expectedHeadSha = decision.headSha;
    void runDirectAction('update-branch', async () => {
      await updateWorkspaceGitHubPrBranch(
        client,
        workspaceCwd,
        prNumber,
        { expectedHeadSha },
        selector,
      );
      return t('prDecision.actions.branchUpdated');
    });
  };

  const handleUpdateLabels = (
    key: string,
    payload: { add?: string[]; remove?: string[] },
    onDone?: () => void,
  ) =>
    void runDirectAction(key, async () => {
      await updateWorkspaceGitHubPrLabels(
        client,
        workspaceCwd,
        prNumber,
        payload,
        selector,
      );
      onDone?.();
      return t('prDecision.actions.labelsUpdated');
    });

  const sortedChecks = useMemo(
    () =>
      decision
        ? [...decision.checks.items].sort(
            (a, b) =>
              CHECK_RANKS[a.status] - CHECK_RANKS[b.status] ||
              a.name.localeCompare(b.name),
          )
        : [],
    [decision],
  );

  const rerunnableFailedRunIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of decision?.checks.items ?? []) {
      if (
        item.status === 'failing' &&
        item.isRerunnableActionsRun &&
        item.runId
      ) {
        ids.add(item.runId);
      }
    }
    return Array.from(ids);
  }, [decision]);

  const handleRerunFailedCi = () => {
    if (!decision?.headSha) return;
    const expectedHeadSha = decision.headSha;
    const runIds = rerunnableFailedRunIds.slice(0, 10);
    const extra = rerunnableFailedRunIds.length - runIds.length;
    const extraMsg =
      extra > 0
        ? ` ${t('prDecision.actions.rerunMoreNotQueued', { count: extra })}`
        : '';
    void runDirectAction('rerun-ci', async () => {
      const res = await rerunWorkspaceGitHubPrFailedChecks(
        client,
        workspaceCwd,
        prNumber,
        { expectedHeadSha, runIds },
        selector,
      );
      if (res.failedRuns.length > 0) {
        const queued =
          res.rerunRunIds.length > 0
            ? ` ${t('prDecision.actions.rerunQueued', { count: res.rerunRunIds.length })}`
            : '';
        const detail = res.failedRuns[0]?.message
          ? ` ${res.failedRuns[0].message}`
          : '';
        return {
          kind: 'error' as const,
          text: `${t('prDecision.actions.rerunFailed', { count: res.failedRuns.length })}${queued}${extraMsg}${detail}`,
        };
      }
      if (res.rerunRunIds.length === 0) {
        return {
          kind: 'error' as const,
          text: t('prDecision.actions.rerunFailed', {
            count: res.skippedRunIds.length || 1,
          }),
        };
      }
      return `${t('prDecision.actions.rerunQueued', { count: res.rerunRunIds.length })}${extraMsg}`;
    });
  };

  const handleCopyPrLink = () => {
    if (!safePrUrl) return;
    void writeClipboardText(safePrUrl)
      .then(() => flashLinkCopied())
      .catch(() =>
        setFeedback({ kind: 'error', text: t('prPanel.actions.copyFailed') }),
      );
  };

  const perms = computeActionFlags(
    decision,
    actionsSupported,
    rerunnableFailedRunIds.length,
  );
  const diffAdditions =
    decision?.additions ??
    (filesState.kind === 'ready' ? filesState.data.additions : undefined);
  const diffDeletions =
    decision?.deletions ??
    (filesState.kind === 'ready' ? filesState.data.deletions : undefined);

  const updatedIso = decision?.updatedAt ?? discussion?.updatedAt;
  const updatedSec = updatedIso ? Date.parse(updatedIso) / 1000 : NaN;
  const updatedLabel = Number.isFinite(updatedSec)
    ? timeAgo(updatedSec, effectiveNow, language)
    : '';
  const effectiveGateStatus = decision
    ? decision.mergeable === 'conflicting'
      ? 'dirty'
      : (decision.mergeStateStatus ?? (decision.isDraft ? 'draft' : 'unknown'))
    : 'unknown';

  const checksCompactLabel = useMemo(() => {
    if (!decision || decision.checks.totalCount === 0) {
      return t('githubPrDetail.checks.none');
    }
    const { failingCount, pendingCount, passingCount } = decision.checks;
    return (
      [
        failingCount > 0
          ? t('prPanel.checks.failingCount', { failing: failingCount })
          : '',
        pendingCount > 0
          ? t('prPanel.checks.pendingCount', { pending: pendingCount })
          : '',
        passingCount > 0
          ? t('prPanel.checks.passingOnly', { passing: passingCount })
          : '',
      ]
        .filter(Boolean)
        .join(' · ') || t('githubPrDetail.checks.none')
    );
  }, [decision, t]);

  const automationReports = decisionResponse?.automationReports ?? [];
  const automationReportWarnings =
    decisionResponse?.automationReportWarnings ?? [];
  const showReportsBlock =
    automationReports.length > 0 ||
    automationReportWarnings.length > 0 ||
    Boolean(decisionResponse?.automationReportsError);

  const handleDiscussionAddToChat = useMemo(() => {
    if (!onAddToChatText) return undefined;
    const fmt = formatDiscussionAddToChat ?? defaultFormatDiscussionAddToChat;
    return (payload: PrDiscussionAddToChatPayload) =>
      onAddToChatText(fmt(prNumber, payload));
  }, [formatDiscussionAddToChat, onAddToChatText, prNumber]);

  const toggleReportExpanded = useCallback((id: string) => {
    setExpandedReportIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  return (
    <div className={styles.panel} data-testid="pr-panel-view">
      <div className={styles.toolbar} data-testid="pr-panel-toolbar">
        <div
          className={styles.segmented}
          role="tablist"
          aria-label={t('prPanel.tabs.ariaLabel')}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'summary'}
            className={`${styles.segmentBtn} ${activeSection === 'summary' ? styles.segmentBtnActive : ''}`}
            data-testid="pr-panel-tab-summary"
            onClick={() => setActiveSection('summary')}
          >
            {t('prPanel.tabs.summary')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSection === 'changes'}
            className={`${styles.segmentBtn} ${activeSection === 'changes' ? styles.segmentBtnActive : ''}`}
            data-testid="pr-panel-tab-changes"
            onClick={() => setActiveSection('changes')}
          >
            {t('prPanel.tabs.changes')}
            {diffAdditions !== undefined && diffDeletions !== undefined && (
              <span
                className={styles.diffBadge}
                data-testid="pr-panel-changes-diff-badge"
              >
                <span className={styles.statAdded}>+{diffAdditions}</span>
                <span className={styles.statDeleted}>−{diffDeletions}</span>
              </span>
            )}
          </button>
        </div>

        <div className={styles.toolbarActions}>
          <button
            type="button"
            className={styles.iconBtn}
            disabled={refreshing}
            aria-busy={refreshing || undefined}
            aria-label={t('prDecision.refresh')}
            title={t('prDecision.refresh')}
            data-testid="pr-panel-refresh"
            onClick={handleRefreshAll}
          >
            <RefreshCwIcon
              size={14}
              className={refreshing ? styles.spinIcon : undefined}
              aria-hidden="true"
            />
          </button>

          {safePrUrl && (
            <button
              type="button"
              className={`${styles.iconBtn} ${linkCopied ? styles.iconCopied : ''}`}
              aria-label={t(
                linkCopied
                  ? 'prPanel.actions.linkCopied'
                  : 'prPanel.actions.copyLink',
              )}
              title={t(
                linkCopied
                  ? 'prPanel.actions.linkCopied'
                  : 'prPanel.actions.copyLink',
              )}
              data-testid="pr-panel-copy-link"
              onClick={handleCopyPrLink}
            >
              {linkCopied ? (
                <CheckIcon size={14} aria-hidden="true" />
              ) : (
                <Link2Icon size={14} aria-hidden="true" />
              )}
            </button>
          )}

          <SafeExternalLink
            href={safePrUrl}
            className={styles.iconLink}
            ariaLabel={t('githubPrDetail.openOnGitHub')}
            title={t('githubPrDetail.openOnGitHub')}
            testId="pr-panel-open-github"
          >
            <ExternalLinkIcon size={14} aria-hidden="true" />
          </SafeExternalLink>

          {perms.canSubmitReview && (
            <button
              type="button"
              className={`${styles.compactBtn} ${styles.primaryBtn}`}
              disabled={busyAction !== null}
              data-testid="pr-panel-review-btn"
              onClick={() => setReviewDialogOpen(true)}
            >
              <CheckCircle2Icon size={13} aria-hidden="true" />
              {t('prDecision.actions.review')}
            </button>
          )}

          {perms.canMerge && (
            <button
              type="button"
              className={`${styles.compactBtn} ${styles.primaryBtn}`}
              disabled={busyAction !== null}
              data-testid="pr-panel-merge-btn"
              onClick={() => setMergeDialogOpen(true)}
            >
              <GitMergeIcon size={13} aria-hidden="true" />
              {t('prDecision.actions.merge')}
            </button>
          )}

          {!perms.canMerge && perms.canMarkReadyPrimary && (
            <button
              type="button"
              className={`${styles.compactBtn} ${styles.primaryBtn}`}
              disabled={busyAction !== null}
              data-testid="pr-panel-mark-ready-btn"
              onClick={() => runStateAction('ready')}
            >
              <GitPullRequestIcon size={13} aria-hidden="true" />
              {t('prDecision.actions.markReady')}
            </button>
          )}

          {perms.hasOverflowActions && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={styles.iconBtn}
                  disabled={busyAction !== null}
                  aria-label={t('prPanel.actions.moreActions')}
                  title={t('prPanel.actions.moreActions')}
                  data-testid="pr-panel-overflow-trigger"
                >
                  <MoreHorizontalIcon size={15} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className={styles.overflowMenu}>
                {perms.canDismiss && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-dismiss"
                    onSelect={() => setDismissDialogOpen(true)}
                  >
                    <ShieldCheckIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.dismiss')}
                  </DropdownMenuItem>
                )}
                {perms.canUpdateBranch && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-update-branch"
                    onSelect={handleUpdateBranch}
                  >
                    <GitBranchIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.updateBranch')}
                  </DropdownMenuItem>
                )}
                {perms.canRerunCi && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-rerun-ci"
                    onSelect={handleRerunFailedCi}
                  >
                    <RotateCwIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.rerunCi')}
                  </DropdownMenuItem>
                )}
                {perms.canEditLabels && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-edit-labels"
                    onSelect={() => {
                      setActiveSection('summary');
                      setLabelsEditorOpen((v) => !v);
                    }}
                  >
                    <TagIcon size={14} aria-hidden="true" />
                    {t('prPanel.actions.editLabels')}
                  </DropdownMenuItem>
                )}
                {perms.canConvertToDraft && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-convert-draft"
                    onSelect={() => runStateAction('draft')}
                  >
                    <GitPullRequestDraftIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.convertDraft')}
                  </DropdownMenuItem>
                )}
                {perms.canReopenPr && (
                  <DropdownMenuItem
                    data-testid="pr-panel-menu-reopen"
                    onSelect={() => runStateAction('reopen')}
                  >
                    <GitPullRequestIcon size={14} aria-hidden="true" />
                    {t('prDecision.actions.reopenPr')}
                  </DropdownMenuItem>
                )}
                {perms.canClosePr && (
                  <>
                    {(perms.canDismiss ||
                      perms.canUpdateBranch ||
                      perms.canRerunCi ||
                      perms.canEditLabels ||
                      perms.canConvertToDraft ||
                      perms.canReopenPr) && <DropdownMenuSeparator />}
                    <DropdownMenuItem
                      variant="destructive"
                      data-testid="pr-panel-menu-close-pr"
                      onSelect={() => setConfirmCloseOpen(true)}
                    >
                      <GitPullRequestClosedIcon size={14} aria-hidden="true" />
                      {t('prDecision.actions.closePr')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      <div className={styles.scrollBody}>
        {confirmCloseOpen && perms.canClosePr && (
          <div
            className={styles.confirmBar}
            role="alert"
            data-testid="pr-panel-close-confirm-bar"
          >
            <span>
              {t('prPanel.actions.closePrConfirmPrompt', { number: prNumber })}
            </span>
            <div className={styles.confirmActions}>
              <button
                type="button"
                className={`${styles.compactBtn} ${styles.dangerBtn}`}
                disabled={busyAction !== null}
                data-testid="pr-panel-close-confirm-btn"
                onClick={() => runStateAction('close')}
              >
                {t('prDecision.actions.confirmClosePr')}
              </button>
              <button
                type="button"
                className={styles.compactBtn}
                disabled={busyAction !== null}
                data-testid="pr-panel-close-cancel-btn"
                onClick={() => setConfirmCloseOpen(false)}
              >
                {t('prDecision.actions.cancel')}
              </button>
            </div>
          </div>
        )}

        {feedback && (
          <div
            role={feedback.kind === 'error' ? 'alert' : 'status'}
            className={`${styles.feedbackBanner} ${feedback.kind === 'error' ? styles.feedbackError : styles.feedbackSuccess}`}
            data-testid="pr-panel-feedback"
          >
            <span className={styles.feedbackContent}>
              {feedback.kind === 'error' ? (
                <AlertCircleIcon size={14} aria-hidden="true" />
              ) : (
                <CheckCircle2Icon size={14} aria-hidden="true" />
              )}
              <span>{feedback.text}</span>
            </span>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t('prDecision.actions.cancel')}
              onClick={() => setFeedback(null)}
            >
              <XIcon size={13} aria-hidden="true" />
            </button>
          </div>
        )}

        {decisionError && decision && (
          <div
            role="alert"
            className={`${styles.feedbackBanner} ${styles.feedbackError}`}
            data-testid="pr-panel-refresh-error"
          >
            <span className={styles.feedbackContent}>
              <AlertCircleIcon size={14} aria-hidden="true" />
              <span>
                {t('prDecision.error')} {decisionError}
              </span>
            </span>
            <button
              type="button"
              className={styles.compactBtn}
              onClick={() => void loadDecision(true)}
            >
              <RefreshCwIcon size={13} aria-hidden="true" />
              {t('prDecision.retry')}
            </button>
          </div>
        )}

        {activeSection === 'summary' && (
          <>
            <header
              className={styles.headerBlock}
              data-testid="pr-panel-header"
            >
              <div className={styles.numberRow}>
                <span className={styles.prNumber}>#{prNumber}</span>
                {decision &&
                  renderStateBadge(effectiveState, decision.isDraft, t)}
                {repo && <span className={styles.repoLabel}>{repo}</span>}
                {safePrUrl && (
                  <AutofixPrActionButton
                    prNumber={prNumber}
                    prUrl={safePrUrl}
                    prState={effectiveState}
                    workspaceCwd={workspaceCwd}
                    prominent={
                      decision?.checks.overall === 'failing' ||
                      decision?.reviewDecision === 'changes_requested'
                    }
                    compact
                  />
                )}
              </div>

              <h3 className={styles.title} data-testid="pr-panel-title">
                {effectiveTitle}
              </h3>

              <div className={styles.metaRow} data-testid="pr-panel-meta">
                {decision?.headRefName && (
                  <span className={styles.branchFlow}>
                    <code className={styles.monoCode}>
                      {decision.headRefName}
                    </code>
                    {decision.baseRefName && (
                      <>
                        <ArrowRightIcon size={12} aria-hidden="true" />
                        <code className={styles.monoCode}>
                          {decision.baseRefName}
                        </code>
                      </>
                    )}
                  </span>
                )}
                {effectiveAuthor && <span>@{effectiveAuthor}</span>}
                {updatedLabel && <span>{updatedLabel}</span>}
                {decision?.headSha && (
                  <code className={styles.monoCode}>
                    {decision.headSha.slice(0, 7)}
                  </code>
                )}
                {decision?.isCrossRepository && (
                  <span className={`${styles.pill} ${styles.pillNeutral}`}>
                    {t('prDecision.forkBadge')}
                  </span>
                )}
                {decision && decision.viewerPermission !== 'unknown' && (
                  <span
                    className={`${styles.pill} ${perms.canWrite ? styles.pillInfo : styles.pillNeutral}`}
                    data-testid="pr-panel-permission"
                  >
                    <ShieldCheckIcon size={12} aria-hidden="true" />
                    {t(`prDecision.permission.${decision.viewerPermission}`)}
                  </span>
                )}
              </div>
            </header>

            {!decisionSupported && (
              <div
                className={styles.sectionBox}
                data-testid="pr-panel-decision-unsupported"
              >
                <span className={styles.sectionMeta}>
                  {t('prPanel.decisionUnsupported')}
                </span>
              </div>
            )}

            {decisionSupported && decisionLoading && !decision && (
              <div
                className={styles.sectionBox}
                aria-busy="true"
                data-testid="pr-panel-decision-loading"
              >
                <span className={styles.sectionMeta}>
                  {t('prDecision.loading')}
                </span>
              </div>
            )}

            {decisionSupported && decisionError && !decision && (
              <div
                className={styles.sectionBox}
                role="alert"
                data-testid="pr-panel-decision-error"
              >
                <span>{t('prDecision.error')}</span>
                <span className={styles.sectionMeta}>{decisionError}</span>
                <div>
                  <button
                    type="button"
                    className={styles.compactBtn}
                    data-testid="pr-panel-decision-retry"
                    onClick={() => void loadDecision(false)}
                  >
                    <RefreshCwIcon size={13} aria-hidden="true" />
                    {t('prDecision.retry')}
                  </button>
                </div>
              </div>
            )}

            {decision && (
              <>
                <div
                  className={styles.statusStrip}
                  data-testid="pr-panel-status-strip"
                >
                  {perms.isOpenOrDraft && (
                    <span
                      className={`${styles.pill} ${mergeGatePillClass(decision.mergeStateStatus, decision.mergeable)}`}
                      data-testid="pr-panel-merge-gate"
                    >
                      <GitMergeIcon size={12} aria-hidden="true" />
                      {t(`prDecision.mergeGate.${effectiveGateStatus}`)}
                    </span>
                  )}

                  {decision.autoMergeRequest && (
                    <span className={`${styles.pill} ${styles.pillInfo}`}>
                      <ClockIcon size={12} aria-hidden="true" />
                      {t('prDecision.autoMergeOn')}
                    </span>
                  )}

                  {decision.approvedBy.length > 0 && (
                    <span
                      className={`${styles.pill} ${styles.pillSuccess}`}
                      data-testid="pr-panel-approved-by"
                    >
                      <CheckCircle2Icon size={12} aria-hidden="true" />
                      {t('prDecision.approvedBy', {
                        logins: `${decision.approvedBy.map((u) => `@${u}`).join(', ')}${decision.approvedByTruncated ? ', …' : ''}`,
                      })}
                    </span>
                  )}

                  {decision.blockingReviews.length > 0 && (
                    <span
                      className={`${styles.pill} ${styles.pillDanger}`}
                      data-testid="pr-panel-blocking-reviews"
                    >
                      <XCircleIcon size={12} aria-hidden="true" />
                      {t('prDecision.blockingReviewsCount', {
                        count: `${decision.blockingReviews.length}${decision.blockingReviewsTruncated ? '+' : ''}`,
                      })}
                    </span>
                  )}

                  {(decision.unresolvedReviewThreads > 0 ||
                    decision.unresolvedReviewThreadsTruncated) && (
                    <span
                      className={`${styles.pill} ${styles.pillWarning}`}
                      data-testid="pr-panel-unresolved-threads"
                    >
                      <MessageSquareIcon size={12} aria-hidden="true" />
                      {t('prDecision.unresolvedThreads', {
                        count: `${decision.unresolvedReviewThreads}${decision.unresolvedReviewThreadsTruncated ? '+' : ''}`,
                      })}
                    </span>
                  )}

                  <button
                    type="button"
                    className={`${styles.pill} ${styles.pillButton} ${CHECKS_TONES[decision.checks.overall]}`}
                    aria-expanded={checksOpen}
                    aria-label={t('prPanel.checks.toggleAria')}
                    data-testid="pr-panel-checks-toggle"
                    onClick={() => setChecksOpen((v) => !v)}
                  >
                    {decision.checks.overall === 'failing' ? (
                      <XCircleIcon size={12} aria-hidden="true" />
                    ) : decision.checks.overall === 'pending' ? (
                      <ClockIcon size={12} aria-hidden="true" />
                    ) : decision.checks.overall === 'passing' ? (
                      <CheckCircle2Icon size={12} aria-hidden="true" />
                    ) : null}
                    {checksCompactLabel}
                    {checksOpen ? (
                      <ChevronDownIcon size={12} aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon size={12} aria-hidden="true" />
                    )}
                  </button>
                </div>

                {checksOpen && (
                  <PrPanelChecksDetails
                    decision={decision}
                    sortedChecks={sortedChecks}
                    canRerunCi={perms.canRerunCi}
                    busyAction={busyAction}
                    onRerunFailedCi={handleRerunFailedCi}
                  />
                )}

                {showReportsBlock && (
                  <PrPanelReportsSection
                    prNumber={prNumber}
                    reports={automationReports}
                    warnings={automationReportWarnings}
                    reportsError={decisionResponse?.automationReportsError}
                    expandedReportIds={expandedReportIds}
                    onToggleReport={toggleReportExpanded}
                    onAddToChatText={onAddToChatText}
                    formatReportAddToChat={formatReportAddToChat}
                  />
                )}

                {(decision.labels.length > 0 || labelsEditorOpen) && (
                  <div
                    className={styles.labelsBlock}
                    data-testid="pr-panel-labels"
                  >
                    <div className={styles.pillRow}>
                      {decision.labels.map((label) => (
                        <span key={label.name} className={styles.labelChip}>
                          <span>{label.name}</span>
                          {perms.canEditLabels && (
                            <button
                              type="button"
                              className={styles.labelRemoveBtn}
                              disabled={busyAction !== null}
                              aria-label={t(
                                'prDecision.actions.removeLabelAria',
                                { label: label.name },
                              )}
                              onClick={() =>
                                handleUpdateLabels(`rm-label:${label.name}`, {
                                  remove: [label.name],
                                })
                              }
                            >
                              <XIcon size={12} aria-hidden="true" />
                            </button>
                          )}
                        </span>
                      ))}
                    </div>

                    {labelsEditorOpen && perms.canEditLabels && (
                      <form
                        className={styles.labelForm}
                        data-testid="pr-panel-label-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const label = newLabelInput.trim();
                          if (label) {
                            handleUpdateLabels(
                              'add-label',
                              { add: [label] },
                              () => setNewLabelInput(''),
                            );
                          }
                        }}
                      >
                        <input
                          type="text"
                          className={styles.labelInput}
                          value={newLabelInput}
                          onChange={(e) => setNewLabelInput(e.target.value)}
                          placeholder={t(
                            'prDecision.actions.addLabelPlaceholder',
                          )}
                          aria-label={t(
                            'prDecision.actions.addLabelPlaceholder',
                          )}
                          data-testid="pr-panel-label-input"
                          disabled={busyAction !== null}
                        />
                        <button
                          type="submit"
                          className={styles.compactBtn}
                          disabled={
                            busyAction !== null || !newLabelInput.trim()
                          }
                          data-testid="pr-panel-label-add"
                        >
                          {t('prDecision.actions.addLabelSubmit')}
                        </button>
                      </form>
                    )}
                  </div>
                )}
              </>
            )}

            {(discussionSupported || decision !== undefined) && (
              <PrDiscussionTimeline
                prNumber={prNumber}
                prUrl={effectivePrUrl}
                now={effectiveNow}
                discussion={discussion}
                discussionLoading={discussionLoading}
                discussionError={discussionError}
                onRetryDiscussion={
                  discussionSupported && fetchDiscussion
                    ? () => void loadDiscussion(true)
                    : undefined
                }
                onLoadOlderComments={
                  discussionSupported && fetchDiscussion
                    ? handleLoadOlderComments
                    : undefined
                }
                loadingOlder={loadingOlder}
                fallbackBody={decision?.bodyExcerpt}
                fallbackAuthor={decision?.author}
                fallbackComments={decision?.recentComments}
                initialFragment={initialFragment}
                onAddToChat={handleDiscussionAddToChat}
                canComment={Boolean(discussionSupported && createComment)}
                onSubmitComment={
                  discussionSupported && createComment
                    ? handleCreateComment
                    : undefined
                }
              />
            )}
          </>
        )}

        {activeSection === 'changes' && (
          <PrPanelChangesSection
            prNumber={prNumber}
            filesState={filesState}
            fileFilterQuery={fileFilterQuery}
            onFileFilterChange={setFileFilterQuery}
            onRetry={() => void loadFiles()}
            onAddToChatText={onAddToChatText}
            formatFileAddToChat={formatFileAddToChat}
          />
        )}
      </div>

      {decision?.headSha && (
        <SubmitPrReviewDialog
          open={reviewDialogOpen}
          onOpenChange={setReviewDialogOpen}
          prNumber={prNumber}
          headSha={decision.headSha}
          onSubmitReview={(req) =>
            submitWorkspaceGitHubPrReview(
              client,
              workspaceCwd,
              prNumber,
              req,
              selector,
            )
          }
          onCompleted={() =>
            handleAfterMutation(t('prDecision.actions.reviewSubmitted'))
          }
        />
      )}

      {dialogPr && (
        <MergePrDialog
          open={mergeDialogOpen}
          onOpenChange={setMergeDialogOpen}
          pr={dialogPr}
          mergeActions={mergeHandlers}
          onActionCompleted={(outcome) =>
            handleAfterMutation(
              t(
                outcome.action === 'merged'
                  ? 'prDecision.actions.mergeCompleted'
                  : outcome.action === 'auto_merge_enabled'
                    ? 'prDecision.actions.autoMergeEnabled'
                    : 'prDecision.actions.autoMergeDisabled',
              ),
            )
          }
        />
      )}

      {dialogPr && (
        <DismissPrReviewDialog
          open={dismissDialogOpen}
          onOpenChange={setDismissDialogOpen}
          pr={dialogPr}
          prActions={dismissHandlers}
          onDismissed={(outcome) =>
            handleAfterMutation(
              t('prDecision.actions.dismissCompleted', {
                count: outcome.dismissedCount,
              }),
            )
          }
        />
      )}
    </div>
  );
}
