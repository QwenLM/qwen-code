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
import type {
  DaemonGitHubPrCheckItem,
  DaemonGitHubPrDecision,
  DaemonGitHubPullRequestFile,
  DaemonGitHubPullRequestFiles,
  DaemonPrAutomationFindingSeverity,
  DaemonPrAutomationReport,
} from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ExternalLinkIcon,
  MessageSquarePlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SearchIcon,
  XCircleIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { Markdown } from '../messages/Markdown';
import { PrPanelFileDiff } from './PrPanelFileDiff';
import type {
  PrFileDiffFetcher,
  PrFileDiffLoadState,
} from './pr-file-diff-types';
import styles from './PrPanelView.module.css';

export type FilesLoadState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | {
      kind: 'error';
      cliUnavailable: boolean;
      detail: string | null;
      headMismatch?: boolean;
    }
  | { kind: 'ready'; data: DaemonGitHubPullRequestFiles };

type FileStatusKind = 'added' | 'deleted' | 'modified' | 'neutral';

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

export function isSafeHttpUrl(url: string | undefined): url is string {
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

function quoteExcerpt(text: string, maxChars = 1200): string {
  const s = text.trim();
  const clipped = s.length > maxChars ? `${s.slice(0, maxChars)}…` : s;
  return clipped
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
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

export function SafeExternalLink({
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

export function PrPanelChecksDetails({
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

export function PrPanelReportsSection({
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

function extractDiffErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const body = (err as { body?: unknown }).body;
  if (body && typeof body === 'object') {
    const bodyCode = (body as { code?: unknown }).code;
    if (typeof bodyCode === 'string' && bodyCode.trim()) return bodyCode.trim();
  }
  const direct = (err as { code?: unknown }).code;
  return typeof direct === 'string' && direct.trim()
    ? direct.trim()
    : undefined;
}

function extractDiffErrorMessage(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const body = (err as { body?: unknown }).body;
  if (body && typeof body === 'object') {
    const msg = (body as { error?: unknown }).error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 240);
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim().slice(0, 240);
  }
  return null;
}

interface PrPanelChangesFileListProps {
  prNumber: number;
  prUrl?: string;
  filesHeadSha?: string;
  files: readonly DaemonGitHubPullRequestFile[];
  emptyFilterMessage: string;
  refreshServerDiffOnFirstExpand?: boolean;
  onInitialDiffRefreshConsumed?: () => void;
  fetchFileDiff?: PrFileDiffFetcher;
  onHeadMismatch?: () => void;
  onRefreshPr?: () => void;
  onAddToChatText?: (text: string) => void;
  fmtFile: (prNumber: number, file: DaemonGitHubPullRequestFile) => string;
  viewedSupported?: boolean;
  pendingViewedPaths?: ReadonlySet<string>;
  onToggleFileViewed?: (file: DaemonGitHubPullRequestFile) => void;
}

function PrPanelChangesFileList({
  prNumber,
  prUrl,
  filesHeadSha,
  files,
  emptyFilterMessage,
  refreshServerDiffOnFirstExpand = false,
  onInitialDiffRefreshConsumed,
  fetchFileDiff,
  onHeadMismatch,
  onRefreshPr,
  onAddToChatText,
  fmtFile,
  viewedSupported = false,
  pendingViewedPaths,
  onToggleFileViewed,
}: PrPanelChangesFileListProps) {
  const { t } = useI18n();
  const [expandedPaths, setExpandedPaths] = useState<Set<string>>(
    () => new Set(),
  );
  const [diffByPath, setDiffByPath] = useState<
    Map<string, PrFileDiffLoadState>
  >(() => new Map());
  const diffByPathRef = useRef<Map<string, PrFileDiffLoadState>>(new Map());
  diffByPathRef.current = diffByPath;
  const abortMapRef = useRef<Map<string, AbortController>>(new Map());
  const pendingServerRefreshPathsRef = useRef<Set<string>>(new Set());
  const pendingServerRefreshRef = useRef(refreshServerDiffOnFirstExpand);
  const onInitialDiffRefreshConsumedRef = useRef(onInitialDiffRefreshConsumed);
  onInitialDiffRefreshConsumedRef.current = onInitialDiffRefreshConsumed;
  const onHeadMismatchRef = useRef(onHeadMismatch);
  onHeadMismatchRef.current = onHeadMismatch;
  const genRef = useRef(0);
  const fetchFileDiffRef = useRef(fetchFileDiff);
  fetchFileDiffRef.current = fetchFileDiff;
  const diffSupported = fetchFileDiff !== undefined;

  useEffect(() => {
    const abortMap = abortMapRef.current;
    return () => {
      genRef.current += 1;
      for (const controller of abortMap.values()) controller.abort();
      abortMap.clear();
    };
  }, []);

  const loadFileDiff = useCallback(
    (filePath: string, refresh = false, consumedInitialRefresh = false) => {
      const fetcher = fetchFileDiffRef.current;
      if (!fetcher) return;
      const existingController = abortMapRef.current.get(filePath);
      if (existingController) existingController.abort();
      const controller = new AbortController();
      abortMapRef.current.set(filePath, controller);
      if (consumedInitialRefresh) {
        pendingServerRefreshPathsRef.current.add(filePath);
      }
      const gen = genRef.current;
      const expectedHeadSha = filesHeadSha;

      setDiffByPath((prev) => {
        const next = new Map(prev);
        next.set(filePath, { kind: 'loading' });
        return next;
      });

      void fetcher(filePath, {
        ...(expectedHeadSha !== undefined ? { headSha: expectedHeadSha } : {}),
        ...(refresh ? { refresh: true } : {}),
        signal: controller.signal,
      })
        .then((res) => {
          if (controller.signal.aborted || genRef.current !== gen) return;
          if (abortMapRef.current.get(filePath) === controller) {
            abortMapRef.current.delete(filePath);
          }
          if (pendingServerRefreshPathsRef.current.delete(filePath)) {
            onInitialDiffRefreshConsumedRef.current?.();
          }
          if (
            expectedHeadSha !== undefined &&
            res.headSha !== undefined &&
            res.headSha.toLowerCase() !== expectedHeadSha.toLowerCase()
          ) {
            setDiffByPath((prev) => {
              const next = new Map(prev);
              next.set(filePath, {
                kind: 'error',
                cliUnavailable: false,
                headMismatch: true,
                detail: `${res.headSha!.slice(0, 7)} ≠ ${expectedHeadSha.slice(0, 7)}`,
              });
              return next;
            });
            onHeadMismatchRef.current?.();
            return;
          }
          setDiffByPath((prev) => {
            const next = new Map(prev);
            next.set(filePath, { kind: 'ready', file: res.file });
            return next;
          });
        })
        .catch((err) => {
          if (controller.signal.aborted || genRef.current !== gen) return;
          if (abortMapRef.current.get(filePath) === controller) {
            abortMapRef.current.delete(filePath);
          }
          if (pendingServerRefreshPathsRef.current.delete(filePath)) {
            pendingServerRefreshRef.current = true;
          }
          const code = extractDiffErrorCode(err);
          const cliUnavailable = code === 'github_cli_unavailable';
          const headMismatch = code === 'pr_head_mismatch';
          const notFound =
            code === 'pr_file_not_found' || code === 'pr_not_found';
          setDiffByPath((prev) => {
            const next = new Map(prev);
            next.set(filePath, {
              kind: 'error',
              cliUnavailable,
              ...(headMismatch ? { headMismatch: true } : {}),
              ...(notFound ? { notFound: true } : {}),
              detail: cliUnavailable ? null : extractDiffErrorMessage(err),
            });
            return next;
          });
          if (headMismatch) {
            onHeadMismatchRef.current?.();
          }
        });
    },
    [filesHeadSha],
  );

  const loadOnDemand = useCallback(
    (filePath: string) => {
      const current = diffByPathRef.current.get(filePath);
      const consumeRefresh = pendingServerRefreshRef.current;
      if (consumeRefresh) pendingServerRefreshRef.current = false;
      const forceRefresh =
        current?.kind === 'error' &&
        !current.notFound &&
        !current.cliUnavailable;
      loadFileDiff(filePath, consumeRefresh || forceRefresh, consumeRefresh);
    },
    [loadFileDiff],
  );

  const handleToggleFile = useCallback(
    (filePath: string) => {
      if (!fetchFileDiffRef.current) return;
      const isExpanded = expandedPaths.has(filePath);
      if (isExpanded) {
        const controller = abortMapRef.current.get(filePath);
        if (controller) {
          controller.abort();
          abortMapRef.current.delete(filePath);
          if (pendingServerRefreshPathsRef.current.delete(filePath)) {
            pendingServerRefreshRef.current = true;
          }
          setDiffByPath((prev) => {
            if (prev.get(filePath)?.kind !== 'loading') return prev;
            const next = new Map(prev);
            next.delete(filePath);
            return next;
          });
        }
        setExpandedPaths((prev) => {
          const next = new Set(prev);
          next.delete(filePath);
          return next;
        });
        return;
      }
      setExpandedPaths((prev) => {
        const next = new Set(prev);
        next.add(filePath);
        return next;
      });
      const current = diffByPathRef.current.get(filePath);
      if (!current || current.kind === 'error') {
        loadOnDemand(filePath);
      }
    },
    [expandedPaths, loadOnDemand],
  );

  if (files.length === 0) {
    return <div className={styles.statusBox}>{emptyFilterMessage}</div>;
  }

  return (
    <div className={styles.filesList} data-testid="pr-panel-files-list">
      {files.map((file) => {
        const meta = FILE_STATUS_META[classifyFileDelta(file)];
        const label = t(meta.labelKey);
        const expanded = diffSupported && expandedPaths.has(file.path);
        const diffState = diffByPath.get(file.path);
        const isViewed = file.viewedState === 'VIEWED';
        const isDismissed = file.viewedState === 'DISMISSED';
        const isPendingViewed = pendingViewedPaths?.has(file.path) === true;
        const rowSummary = (
          <>
            {diffSupported &&
              (expanded ? (
                <ChevronDownIcon
                  size={14}
                  className={styles.fileChevron}
                  aria-hidden="true"
                />
              ) : (
                <ChevronRightIcon
                  size={14}
                  className={styles.fileChevron}
                  aria-hidden="true"
                />
              ))}
            <span
              className={`${styles.fileStatusBadge} ${meta.cls}`}
              role="img"
              aria-label={label}
              title={label}
            >
              {meta.symbol}
            </span>
            <span className={styles.filePath}>{file.path}</span>
            {isDismissed && (
              <span
                className={styles.fileDismissedBadge}
                title={t('prPanel.files.dismissedTooltip')}
                data-testid="pr-panel-file-dismissed-badge"
              >
                {t('prPanel.files.dismissedBadge')}
              </span>
            )}
            <span className={styles.fileDelta}>
              <span className={styles.statAdded}>+{file.additions}</span>
              <span className={styles.statDeleted}>−{file.deletions}</span>
            </span>
          </>
        );

        return (
          <div
            key={file.path}
            className={styles.fileItem}
            data-testid="pr-panel-file-row"
            data-viewed-state={file.viewedState ?? 'unknown'}
          >
            <div
              className={`${
                diffSupported
                  ? `${styles.fileRow} ${styles.fileRowInteractive}`
                  : styles.fileRow
              } ${isViewed ? styles.fileRowViewed : ''}`}
            >
              {viewedSupported && onToggleFileViewed && (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={isViewed}
                  aria-busy={isPendingViewed || undefined}
                  aria-label={t(
                    isViewed
                      ? 'prPanel.files.unmarkViewedAria'
                      : 'prPanel.files.markViewedAria',
                    { path: file.path },
                  )}
                  title={t(
                    isViewed
                      ? 'prPanel.files.viewedTooltip'
                      : 'prPanel.files.markViewedTooltip',
                  )}
                  className={`${styles.fileViewedToggle} ${isViewed ? styles.fileViewedToggleChecked : ''}`}
                  data-testid="pr-panel-file-viewed-toggle"
                  disabled={isPendingViewed}
                  onClick={() => onToggleFileViewed(file)}
                >
                  <span className={styles.fileViewedBox} aria-hidden="true">
                    {isViewed && <CheckIcon size={11} />}
                  </span>
                </button>
              )}
              {diffSupported ? (
                <button
                  type="button"
                  className={
                    expanded
                      ? `${styles.fileToggleBtn} ${styles.fileToggleBtnExpanded}`
                      : styles.fileToggleBtn
                  }
                  aria-expanded={expanded}
                  aria-label={t(
                    expanded
                      ? 'prPanel.changes.collapseDiffAria'
                      : 'prPanel.changes.expandDiffAria',
                    { path: file.path },
                  )}
                  data-testid="pr-panel-file-toggle"
                  onClick={() => handleToggleFile(file.path)}
                >
                  {rowSummary}
                </button>
              ) : (
                rowSummary
              )}
              {onAddToChatText && (
                <button
                  type="button"
                  className={styles.iconBtn}
                  aria-label={t('prPanel.actions.addFileToChatAria', {
                    path: file.path,
                  })}
                  title={t('prPanel.actions.addToChat')}
                  data-testid="pr-panel-file-add-to-chat"
                  onClick={() => onAddToChatText(fmtFile(prNumber, file))}
                >
                  <MessageSquarePlusIcon size={14} aria-hidden="true" />
                </button>
              )}
            </div>
            {expanded && (
              <PrPanelFileDiff
                filePath={file.path}
                prUrl={prUrl}
                state={diffState ?? { kind: 'loading' }}
                onRetry={() => loadOnDemand(file.path)}
                onRefreshPr={onRefreshPr}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

export function PrPanelChangesSection({
  prNumber,
  prUrl,
  filesState,
  filesResetKey,
  refreshServerDiffOnFirstExpand = false,
  onInitialDiffRefreshConsumed,
  fileFilterQuery,
  onFileFilterChange,
  onRetry,
  onRefreshPr,
  onDiffHeadMismatch,
  fetchFileDiff,
  onAddToChatText,
  formatFileAddToChat,
  viewedSupported = false,
  pendingViewedPaths,
  onToggleFileViewed,
}: {
  prNumber: number;
  prUrl?: string;
  filesState: FilesLoadState;
  filesResetKey?: string;
  refreshServerDiffOnFirstExpand?: boolean;
  onInitialDiffRefreshConsumed?: () => void;
  fileFilterQuery: string;
  onFileFilterChange: (value: string) => void;
  onRetry: () => void;
  onRefreshPr?: () => void;
  onDiffHeadMismatch?: () => void;
  fetchFileDiff?: PrFileDiffFetcher;
  onAddToChatText?: (text: string) => void;
  formatFileAddToChat?: (
    prNumber: number,
    file: DaemonGitHubPullRequestFile,
  ) => string;
  viewedSupported?: boolean;
  pendingViewedPaths?: ReadonlySet<string>;
  onToggleFileViewed?: (file: DaemonGitHubPullRequestFile) => void;
}) {
  const { t } = useI18n();
  const filesHeadSha =
    filesState.kind === 'ready' && filesState.data.headSha
      ? filesState.data.headSha
      : undefined;
  const listResetKey = `${filesResetKey ?? `${prNumber}:${filesHeadSha ?? ''}`}:${fetchFileDiff !== undefined ? '1' : '0'}`;

  const hasHidden =
    filesState.kind === 'ready' && filesState.data.hiddenCount > 0;
  const viewedCount = useMemo(
    () =>
      filesState.kind === 'ready'
        ? filesState.data.files.filter((f) => f.viewedState === 'VIEWED').length
        : 0,
    [filesState],
  );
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
            {viewedCount > 0 && filesState.data.files.length > 0 && (
              <span
                className={styles.filesViewedSummary}
                data-testid="pr-panel-files-viewed-count"
              >
                {t(
                  filesState.data.hiddenCount > 0
                    ? 'prPanel.files.viewedCountPartial'
                    : 'prPanel.files.viewedCount',
                  {
                    viewed: viewedCount,
                    total:
                      filesState.data.files.length +
                      filesState.data.hiddenCount,
                  },
                )}
              </span>
            )}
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

              <PrPanelChangesFileList
                key={listResetKey}
                prNumber={prNumber}
                prUrl={prUrl}
                filesHeadSha={filesHeadSha}
                files={filtered}
                emptyFilterMessage={t(
                  hasHidden
                    ? 'githubPrDetail.files.filterNoMatchesLoaded'
                    : 'githubPrDetail.files.filterNoMatches',
                )}
                refreshServerDiffOnFirstExpand={refreshServerDiffOnFirstExpand}
                onInitialDiffRefreshConsumed={onInitialDiffRefreshConsumed}
                fetchFileDiff={fetchFileDiff}
                onHeadMismatch={onDiffHeadMismatch}
                onRefreshPr={onRefreshPr}
                onAddToChatText={onAddToChatText}
                fmtFile={fmtFile}
                viewedSupported={viewedSupported}
                pendingViewedPaths={pendingViewedPaths}
                onToggleFileViewed={onToggleFileViewed}
              />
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
