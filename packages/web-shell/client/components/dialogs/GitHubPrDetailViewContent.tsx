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
  AlertCircleIcon,
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckCircle2Icon,
  ClockIcon,
  ExternalLinkIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  PanelRightIcon,
  RefreshCwIcon,
  SearchIcon,
  XCircleIcon,
  XIcon,
} from 'lucide-react';
import type {
  DaemonGitHubPrDecision,
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestFile,
  DaemonGitHubPullRequestFiles,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { PrDiffLinks } from './PrDiffLinks';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { timeAgo } from '../../utils/timeAgo';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import { trimmedBranch } from '../sidebar/session-stack';
import { isValidTargetBranchName } from '../sidebar/session-pr-stack-context';
import { parseGitHubPrUrl, usePrLinkOpener } from '../pr-panel/pr-link';
import styles from './GitHubPrDetailView.module.css';

function safeDisplayBranch(value: string | undefined): string | undefined {
  const branch = value ? trimmedBranch(value) : undefined;
  return branch && isValidTargetBranchName(branch) ? branch : undefined;
}

function daemonErrorMessage(err: unknown): string | null {
  if (err && typeof err === 'object') {
    const body = (err as { body?: unknown }).body;
    if (body && typeof body === 'object') {
      const msg = (body as { error?: unknown }).error;
      if (typeof msg === 'string' && msg.trim().length > 0) {
        return msg.trim().slice(0, 240);
      }
    }
    if (err instanceof Error && err.message.trim().length > 0) {
      return err.message.trim().slice(0, 240);
    }
  }
  return null;
}

/**
 * Read a daemon error code without importing the daemon session context, so
 * this detail content stays daemon-runtime-free for the Managed host.
 */
function readPrErrorCode(error: unknown): string | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('body' in error) ||
    typeof error.body !== 'object' ||
    error.body === null ||
    Array.isArray(error.body)
  ) {
    return undefined;
  }
  const code = (error.body as Record<string, unknown>)['code'];
  return typeof code === 'string' ? code : undefined;
}

type FileStatusKind = 'added' | 'deleted' | 'modified' | 'neutral';

function classifyFileDelta(file: DaemonGitHubPullRequestFile): FileStatusKind {
  if (file.additions > 0 && file.deletions === 0) return 'added';
  if (file.additions === 0 && file.deletions > 0) return 'deleted';
  if (file.additions > 0 && file.deletions > 0) return 'modified';
  return 'neutral';
}

const FILE_STATUS_META: Record<
  FileStatusKind,
  { symbol: string; labelKey: string; className: string }
> = {
  added: {
    symbol: '+',
    labelKey: 'githubPrDetail.files.statusAdded',
    className: styles.fileStatusAdded,
  },
  deleted: {
    symbol: '−',
    labelKey: 'githubPrDetail.files.statusDeleted',
    className: styles.fileStatusDeleted,
  },
  modified: {
    symbol: '±',
    labelKey: 'githubPrDetail.files.statusModified',
    className: styles.fileStatusModified,
  },
  neutral: {
    symbol: '•',
    labelKey: 'githubPrDetail.files.statusNeutral',
    className: styles.fileStatusNeutral,
  },
};

type FilesLoadState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'error'; cliUnavailable: boolean; detail: string | null }
  | { kind: 'ready'; data: DaemonGitHubPullRequestFiles };

/** Arguments handed to the Daemon-supplied PR decision console renderer. */
export interface PrDecisionConsoleRenderArgs {
  pr: DaemonGitHubPullRequest;
  workspaceCwd: string;
  repo?: string;
  now: number;
  stackSessions?: readonly DaemonSessionSummary[];
  onDecisionMutated?: (diffChanged?: boolean) => void;
  onDecisionLoaded: (decision: DaemonGitHubPrDecision | null) => void;
}

export interface GitHubPrDetailViewProps {
  pr: DaemonGitHubPullRequest;
  stackSessions?: readonly DaemonSessionSummary[];
  listedPrs?: readonly DaemonGitHubPullRequest[];
  listedPrsComplete?: boolean;
  workspaceCwd: string;
  repo?: string;
  now: number;
  onBack: () => void;
  onActionTriggered?: () => void;
  onDecisionMutated?: (diffChanged?: boolean) => void;
  /** Extension slot reserved for follow-up PR mutation actions (e.g. #20346). */
  extraActions?: ReactNode;
  /** Extension slot reserved for follow-up detail panels (e.g. #20282). */
  extraSections?: ReactNode;
}

export function GitHubPrDetailViewContent({
  pr,
  stackSessions,
  listedPrs,
  listedPrsComplete,
  workspaceCwd,
  repo,
  now,
  onBack,
  onActionTriggered,
  onDecisionMutated,
  listFiles,
  cancelFileRequest,
  decisionSupported,
  renderDecisionConsole,
  readOnly,
  extraActions,
  extraSections,
}: GitHubPrDetailViewProps & {
  listFiles: (
    prNumber: number,
    repo?: string,
    signal?: AbortSignal,
  ) => Promise<DaemonGitHubPullRequestFiles>;
  cancelFileRequest?: boolean;
  decisionSupported: boolean;
  renderDecisionConsole?: (args: PrDecisionConsoleRenderArgs) => ReactNode;
  readOnly: boolean;
}) {
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const openPrLink = usePrLinkOpener();
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const [filesState, setFilesState] = useState<FilesLoadState>({
    kind: 'loading',
  });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [filterQuery, setFilterQuery] = useState('');
  const [liveDecision, setLiveDecision] =
    useState<DaemonGitHubPrDecision | null>(null);
  const handleDecisionMutated = useCallback(
    (diffChanged = false) => {
      onDecisionMutated?.(diffChanged);
      if (diffChanged) setReloadNonce((n) => n + 1);
    },
    [onDecisionMutated],
  );

  useEffect(() => {
    backButtonRef.current?.focus();
  }, [pr.number]);

  useEffect(() => {
    setFilterQuery('');
    setLiveDecision(null);
  }, [pr.number, workspaceCwd, repo]);

  useEffect(() => {
    let cancelled = false;
    setFilesState({ kind: 'loading' });
    const controller = cancelFileRequest ? new AbortController() : undefined;
    const request = controller
      ? listFiles(pr.number, repo, controller.signal)
      : listFiles(pr.number, repo);
    request
      .then((res) => {
        if (cancelled) return;
        if (!res.available) {
          setFilesState({ kind: 'unavailable' });
          return;
        }
        setFilesState({ kind: 'ready', data: res });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const cliUnavailable =
          readPrErrorCode(err) === 'github_cli_unavailable';
        setFilesState({
          kind: 'error',
          cliUnavailable,
          detail: cliUnavailable ? null : daemonErrorMessage(err),
        });
      });
    return () => {
      cancelled = true;
      controller?.abort();
    };
  }, [listFiles, pr.number, repo, reloadNonce, cancelFileRequest]);

  const hiddenCount =
    filesState.kind === 'ready' ? filesState.data.hiddenCount : 0;
  const hasHiddenFiles = hiddenCount > 0;
  const trimmedQuery = filterQuery.trim().toLowerCase();
  const filteredFiles = useMemo(() => {
    if (filesState.kind !== 'ready') return [];
    if (!trimmedQuery) return filesState.data.files;
    return filesState.data.files.filter((file) =>
      file.path.toLowerCase().includes(trimmedQuery),
    );
  }, [filesState, trimmedQuery]);

  const effectiveState = liveDecision?.state ?? pr.state;
  const effectiveReviewDecision =
    liveDecision !== null
      ? (liveDecision.reviewDecision ?? null)
      : pr.reviewDecision;
  const effectiveChecks = liveDecision?.checks.overall ?? pr.checks;
  const effectiveTitle = liveDecision?.title || pr.title;
  const effectiveUrl = liveDecision?.url || pr.url;
  const effectiveAuthor = liveDecision?.author || pr.author;
  const effectiveHeadRefName = safeDisplayBranch(
    liveDecision?.headRefName ?? pr.headRefName,
  );
  const effectiveBaseRefName = safeDisplayBranch(
    liveDecision?.baseRefName ?? pr.baseRefName,
  );
  const effectiveUpdatedAt = liveDecision?.updatedAt
    ? Math.floor(Date.parse(liveDecision.updatedAt) / 1000)
    : pr.updatedAt;

  const needsAutofixAttention =
    effectiveChecks === 'failing' ||
    effectiveReviewDecision === 'changes_requested';

  const stateBadge =
    effectiveState === 'merged'
      ? {
          className: styles.stateMerged,
          label: t('githubPrDetail.state.merged'),
          icon: <GitMergeIcon size={13} aria-hidden="true" />,
        }
      : effectiveState === 'closed'
        ? {
            className: styles.stateClosed,
            label: t('githubPrDetail.state.closed'),
            icon: <GitPullRequestClosedIcon size={13} aria-hidden="true" />,
          }
        : effectiveState === 'draft'
          ? {
              className: styles.stateDraft,
              label: t('githubPrDetail.state.draft'),
              icon: <GitPullRequestDraftIcon size={13} aria-hidden="true" />,
            }
          : {
              className: styles.stateOpen,
              label: t('githubPrDetail.state.open'),
              icon: <GitPullRequestIcon size={13} aria-hidden="true" />,
            };

  const reviewBadge =
    effectiveReviewDecision === 'approved'
      ? {
          className: styles.reviewApproved,
          label: t('githubPrs.reviewApproved'),
        }
      : effectiveReviewDecision === 'changes_requested'
        ? {
            className: styles.reviewChanges,
            label: t('githubPrs.reviewChanges'),
          }
        : effectiveReviewDecision === 'review_required'
          ? {
              className: styles.reviewRequired,
              label: t('githubPrs.reviewRequired'),
            }
          : null;

  const checksBadge =
    effectiveChecks === 'passing'
      ? {
          className: styles.checksPassing,
          label: t('githubPrs.checksPassing'),
          icon: <CheckCircle2Icon size={12} aria-hidden="true" />,
        }
      : effectiveChecks === 'failing'
        ? {
            className: styles.checksFailing,
            label: t('githubPrs.checksFailing'),
            icon: <XCircleIcon size={12} aria-hidden="true" />,
          }
        : effectiveChecks === 'pending'
          ? {
              className: styles.checksPending,
              label: t('githubPrs.checksPending'),
              icon: <ClockIcon size={12} aria-hidden="true" />,
            }
          : {
              className: styles.checksNone,
              label: t('githubPrDetail.checks.none'),
              icon: null,
            };

  const updatedLabel = effectiveUpdatedAt
    ? timeAgo(effectiveUpdatedAt, now, language)
    : '';

  return (
    <div className={styles.container} data-testid="pr-detail-view">
      <div className={styles.topBar}>
        <button
          ref={backButtonRef}
          type="button"
          className={styles.backButton}
          onClick={onBack}
          data-testid="pr-detail-back"
        >
          <ArrowLeftIcon size={15} aria-hidden="true" />
          <span>{t('githubPrDetail.back')}</span>
        </button>

        <div className={styles.topActions}>
          {openPrLink && (
            <button
              type="button"
              className={styles.openGitHubLink}
              data-testid="pr-detail-open-in-panel"
              onClick={() => {
                const parsed = parseGitHubPrUrl(pr.url);
                const opened = openPrLink({
                  prNumber: pr.number,
                  prUrl: parsed?.url ?? pr.url,
                  ...(parsed?.repoSlug ? { repo: parsed.repoSlug } : {}),
                  title: liveDecision?.title ?? pr.title,
                  prState: liveDecision?.isDraft ? 'draft' : effectiveState,
                  workspaceCwd,
                });
                if (opened) onActionTriggered?.();
              }}
            >
              <PanelRightIcon size={14} aria-hidden="true" />
              <span>{t('prPanel.actions.openInPanel')}</span>
            </button>
          )}
          <a
            href={effectiveUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={styles.openGitHubLink}
            onClick={(event) => openExternalLink(event, effectiveUrl)}
            data-testid="pr-detail-open-github"
          >
            <span>{t('githubPrDetail.openOnGitHub')}</span>
            <ExternalLinkIcon size={14} aria-hidden="true" />
          </a>
          {!readOnly && (
            <AutofixPrActionButton
              prNumber={pr.number}
              prUrl={effectiveUrl}
              prState={effectiveState}
              workspaceCwd={workspaceCwd}
              prominent={needsAutofixAttention}
              onTriggered={onActionTriggered}
            />
          )}
          {extraActions}
        </div>
      </div>

      <div className={styles.headerBlock}>
        <div className={styles.numberRow}>
          <span className={styles.prNumber}>#{pr.number}</span>
          <span
            className={`${styles.stateBadge} ${stateBadge.className}`}
            data-testid="pr-detail-state"
          >
            {stateBadge.icon}
            <span>{stateBadge.label}</span>
          </span>
        </div>
        <h3 className={styles.title} data-testid="pr-detail-title">
          {effectiveTitle || t('sidebar.sessionPr', { number: pr.number })}
        </h3>
      </div>

      <div className={styles.metaSection} data-testid="pr-detail-meta">
        {effectiveHeadRefName && (
          <span className={styles.branchFlow} data-testid="pr-detail-branches">
            <code className={styles.branchCode}>{effectiveHeadRefName}</code>
            {effectiveBaseRefName && (
              <>
                <ArrowRightIcon size={12} aria-hidden="true" />
                <code className={styles.branchCode}>
                  {effectiveBaseRefName}
                </code>
              </>
            )}
          </span>
        )}
        {effectiveAuthor && (
          <span className={styles.metaItem}>@{effectiveAuthor}</span>
        )}
        {updatedLabel && (
          <span className={styles.metaItem}>{updatedLabel}</span>
        )}
        {reviewBadge && (
          <span className={`${styles.reviewBadge} ${reviewBadge.className}`}>
            {reviewBadge.label}
          </span>
        )}
        <span className={`${styles.checksBadge} ${checksBadge.className}`}>
          {checksBadge.icon}
          <span>{checksBadge.label}</span>
        </span>
      </div>

      <PrDiffLinks
        pr={pr}
        repo={repo}
        workspaceCwd={workspaceCwd}
        sessions={readOnly ? undefined : stackSessions}
        listedPrs={listedPrs}
        listedPrsComplete={listedPrsComplete}
        decision={liveDecision}
        filesHead={
          filesState.kind === 'ready' ? filesState.data.headSha : undefined
        }
      />

      {decisionSupported &&
        renderDecisionConsole?.({
          pr,
          workspaceCwd,
          repo,
          now,
          stackSessions: readOnly ? undefined : stackSessions,
          onDecisionMutated: handleDecisionMutated,
          onDecisionLoaded: setLiveDecision,
        })}

      <section
        className={styles.filesSection}
        data-testid="pr-detail-files-section"
      >
        <div className={styles.filesHeader}>
          <h4 className={styles.filesHeading}>
            {t('githubPrDetail.files.heading')}
          </h4>
          {filesState.kind === 'ready' && (
            <div
              className={styles.filesSummary}
              data-testid="pr-detail-files-summary"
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
                  className={styles.headSha}
                  title={t('githubPrDetail.headSha', {
                    sha: filesState.data.headSha,
                  })}
                  data-testid="pr-detail-head-sha"
                >
                  {filesState.data.headSha.slice(0, 7)}
                </code>
              )}
            </div>
          )}
        </div>

        {filesState.kind === 'loading' && (
          <div className={styles.statusBox} role="status">
            <span className={styles.spinner} aria-hidden="true" />
            <span>{t('githubPrDetail.files.loading')}</span>
          </div>
        )}

        {filesState.kind === 'unavailable' && (
          <div className={styles.statusBox}>
            <span>{t('githubPrDetail.files.unavailable')}</span>
          </div>
        )}

        {filesState.kind === 'error' && (
          <div className={styles.statusBox} role="alert">
            <AlertCircleIcon size={16} aria-hidden="true" />
            <span>
              {filesState.cliUnavailable
                ? t('githubPrs.cliUnavailable')
                : t('githubPrDetail.files.error')}
            </span>
            {filesState.detail && (
              <p className={styles.statusErrorDetail}>{filesState.detail}</p>
            )}
            <button
              type="button"
              className={styles.retryButton}
              onClick={() => setReloadNonce((n) => n + 1)}
              data-testid="pr-detail-files-retry"
            >
              <RefreshCwIcon size={14} aria-hidden="true" />
              <span>{t('githubPrDetail.files.retry')}</span>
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
                      value={filterQuery}
                      onChange={(event) => setFilterQuery(event.target.value)}
                      placeholder={t('githubPrDetail.files.filterPlaceholder')}
                      aria-label={t('githubPrDetail.files.filterAria')}
                      data-testid="pr-detail-file-filter"
                    />
                    {filterQuery && (
                      <button
                        type="button"
                        className={styles.filterClearBtn}
                        aria-label={t('githubPrDetail.files.filterClear')}
                        onClick={() => setFilterQuery('')}
                      >
                        <XIcon size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  {trimmedQuery && (
                    <span className={styles.filterCount}>
                      {t(
                        hasHiddenFiles
                          ? 'githubPrDetail.files.filterMatchesLoaded'
                          : 'githubPrDetail.files.filterMatches',
                        {
                          shown: filteredFiles.length,
                          total: filesState.data.files.length,
                        },
                      )}
                    </span>
                  )}
                </div>

                {filteredFiles.length === 0 ? (
                  <div className={styles.statusBox}>
                    <span>
                      {t(
                        hasHiddenFiles
                          ? 'githubPrDetail.files.filterNoMatchesLoaded'
                          : 'githubPrDetail.files.filterNoMatches',
                      )}
                    </span>
                  </div>
                ) : (
                  <div
                    className={styles.filesList}
                    data-testid="pr-detail-files-list"
                  >
                    {filteredFiles.map((file) => {
                      const statusKind = classifyFileDelta(file);
                      const statusMeta = FILE_STATUS_META[statusKind];
                      const statusLabel = t(statusMeta.labelKey);
                      return (
                        <div
                          key={file.path}
                          className={styles.fileRow}
                          data-testid="pr-detail-file-row"
                        >
                          <span
                            className={`${styles.fileStatusBadge} ${statusMeta.className}`}
                            role="img"
                            aria-label={statusLabel}
                            title={statusLabel}
                          >
                            {statusMeta.symbol}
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
                data-testid="pr-detail-files-truncated"
              >
                {t('githubPrDetail.files.truncated', {
                  count: filesState.data.hiddenCount,
                })}
              </div>
            )}
          </>
        )}
      </section>

      {extraSections && (
        <div
          className={styles.extraSections}
          data-slot="pr-detail-extra-sections"
        >
          {extraSections}
        </div>
      )}
    </div>
  );
}
