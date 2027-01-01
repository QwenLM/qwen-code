/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  CheckIcon,
  ClockIcon,
  ExternalLinkIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  MessageSquareIcon,
  PlusIcon,
  XIcon,
} from 'lucide-react';
import type {
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestChecks,
  DaemonGitHubPullRequestFiles,
  DaemonGitHubPullRequestList,
  DaemonGitHubPullRequestsQuery,
  DaemonSessionPrActivity,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { ManagedPrListTimeout } from '../managed/managed-pr-list-timeout';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { timeAgo } from '../../utils/timeAgo';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import { useAutofixPrOptional } from '../autofixPr/AutofixPrContext';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  PR_LIST_DEFAULT_LIMIT,
  computePrQuickFilterCounts,
  enrichGitHubPullRequestsWithActivity,
  filterAndSortPullRequests,
  formatPrBranchDisplay,
  isPrNeedsAttention,
  isPrVerificationFailed,
  sanitizeServerSearchQuery,
  type FilterableGitHubPullRequest,
  type GitHubPrQuickFilter,
  type GitHubPrSortOrder,
  type GitHubPrStateFilter,
} from './github-prs-filter-model';
import {
  findLinkedSessionsForPr,
  type LinkedPrSession,
} from './github-prs-session-links';
import {
  GitHubPrDetailViewContent,
  type PrDecisionConsoleRenderArgs,
} from './GitHubPrDetailViewContent';
import { GitHubPrsFilterBar } from './GitHubPrsFilterBar';
import {
  GitHubPrsErrorState,
  GitHubPrsToolbar,
  parsePrsLoadError,
  type PrsLoadError,
} from './GitHubPrsToolbar';
import styles from './GitHubPrsDialog.module.css';

const SEARCH_DEBOUNCE_MS = 400;

function ReviewBadge({
  decision,
}: {
  decision: DaemonGitHubPullRequest['reviewDecision'];
}) {
  const { t } = useI18n();
  if (decision === 'approved') {
    return (
      <span className={`${styles.badge} ${styles.badgeApproved}`}>
        {t('githubPrs.reviewApproved')}
      </span>
    );
  }
  if (decision === 'changes_requested') {
    return (
      <span className={`${styles.badge} ${styles.badgeChanges}`}>
        {t('githubPrs.reviewChanges')}
      </span>
    );
  }
  if (decision === 'review_required') {
    return (
      <span className={`${styles.badge} ${styles.badgeReviewRequired}`}>
        {t('githubPrs.reviewRequired')}
      </span>
    );
  }
  return null;
}

function ChecksIcon({ checks }: { checks: DaemonGitHubPullRequestChecks }) {
  const { t } = useI18n();
  if (checks === 'none') return null;
  if (checks === 'passing') {
    return (
      <span
        className={styles.checksPassing}
        role="img"
        aria-label={t('githubPrs.checksPassing')}
        title={t('githubPrs.checksPassing')}
      >
        <CheckIcon size={13} aria-hidden="true" />
      </span>
    );
  }
  if (checks === 'failing') {
    return (
      <span
        className={styles.checksFailing}
        role="img"
        aria-label={t('githubPrs.checksFailing')}
        title={t('githubPrs.checksFailing')}
      >
        <XIcon size={13} aria-hidden="true" />
      </span>
    );
  }
  return (
    <span
      className={styles.checksPending}
      role="img"
      aria-label={t('githubPrs.checksPending')}
      title={t('githubPrs.checksPending')}
    >
      <ClockIcon size={13} aria-hidden="true" />
    </span>
  );
}

function PullRequestStateIcon({
  state,
}: {
  state: DaemonGitHubPullRequest['state'];
}) {
  switch (state) {
    case 'draft':
      return (
        <GitPullRequestDraftIcon
          size={13}
          className={styles.stateDraft}
          aria-hidden="true"
        />
      );
    case 'merged':
      return (
        <GitMergeIcon
          size={13}
          className={styles.stateMerged}
          aria-hidden="true"
        />
      );
    case 'closed':
      return (
        <GitPullRequestClosedIcon
          size={13}
          className={styles.stateClosed}
          aria-hidden="true"
        />
      );
    default:
      return (
        <GitPullRequestIcon
          size={13}
          className={styles.stateOpen}
          aria-hidden="true"
        />
      );
  }
}

/** Arguments handed to the Daemon-supplied per-row PR actions renderer. */
export interface PrRowActionsRenderArgs {
  pr: DaemonGitHubPullRequest;
  workspaceCwd: string;
  sessionId?: string;
  linkedSessions: readonly LinkedPrSession[];
  onOpenSession?: (sessionId: string) => void;
  onNewWorktreeSession?: () => void;
  onBoundToSession?: (prUrl: string, sessionId: string) => void;
}

function PullRequestRow({
  pr,
  now,
  workspaceCwd,
  sessionId,
  linkedSessions,
  readOnly,
  renderPrRowActions,
  onOpenSession,
  onNewWorktreeSession,
  onBoundToSession,
  onOpenDetail,
  onActionTriggered,
}: {
  pr: FilterableGitHubPullRequest;
  now: number;
  workspaceCwd: string;
  sessionId?: string;
  linkedSessions: readonly LinkedPrSession[];
  readOnly?: boolean;
  renderPrRowActions?: (args: PrRowActionsRenderArgs) => ReactNode;
  onOpenSession?: (sessionId: string) => void;
  onNewWorktreeSession?: () => void;
  onBoundToSession?: (prUrl: string, sessionId: string) => void;
  onOpenDetail: (pr: DaemonGitHubPullRequest) => void;
  onActionTriggered?: () => void;
}) {
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const stateBadge =
    pr.state === 'merged' ? (
      <span
        data-testid={`github-pr-state-badge-merged-${pr.number}`}
        className={`${styles.badge} ${styles.badgeMerged}`}
      >
        {t('workspacePrsS2.badge.merged')}
      </span>
    ) : pr.state === 'closed' ? (
      <span
        data-testid={`github-pr-state-badge-closed-${pr.number}`}
        className={`${styles.badge} ${styles.badgeClosed}`}
      >
        {t('workspacePrsS2.badge.closed')}
      </span>
    ) : null;
  const isOpenLike = pr.state === 'open' || pr.state === 'draft';
  const needsAutofixAttention = isPrNeedsAttention(pr);
  const hasConflict = isOpenLike && pr.mergeable === 'conflicting';
  const hasFailingVerification = isOpenLike && isPrVerificationFailed(pr);
  const hasReviewBadge =
    pr.reviewDecision === 'approved' ||
    pr.reviewDecision === 'changes_requested' ||
    pr.reviewDecision === 'review_required';
  const hasChecks =
    pr.checks === 'passing' ||
    pr.checks === 'failing' ||
    pr.checks === 'pending';
  const branchDisplay = formatPrBranchDisplay(pr);
  const openLabel = t('githubPrs.open', { number: pr.number });

  return (
    <div className={styles.prRow} data-testid={`github-pr-row-${pr.number}`}>
      <button
        type="button"
        className={styles.prMain}
        onClick={() => onOpenDetail(pr)}
        data-testid={`pr-row-${pr.number}`}
      >
        <span className={styles.prLine}>
          <PullRequestStateIcon state={pr.state} />
          <span className={styles.prTitle}>{pr.title}</span>
          {(stateBadge ||
            hasConflict ||
            hasFailingVerification ||
            hasReviewBadge ||
            hasChecks) && (
            <span className={styles.prStatus}>
              {stateBadge}
              {hasConflict && (
                <span
                  data-testid={`github-pr-conflict-badge-${pr.number}`}
                  className={`${styles.badge} ${styles.badgeChanges}`}
                >
                  {t('watchFleet.badge.conflict')}
                </span>
              )}
              {hasFailingVerification && (
                <span
                  data-testid={`github-pr-verification-failed-badge-${pr.number}`}
                  className={`${styles.badge} ${styles.badgeChanges}`}
                >
                  {t('watchFleet.badge.verificationFailed')}
                </span>
              )}
              <ReviewBadge decision={pr.reviewDecision} />
              {hasChecks && <ChecksIcon checks={pr.checks} />}
            </span>
          )}
        </span>
        <span className={styles.prMeta}>
          #{pr.number}
          {branchDisplay.text ? (
            <>
              {' · '}
              <span
                className={
                  branchDisplay.isStacked ? styles.stackedBranch : undefined
                }
                title={
                  branchDisplay.isStacked && branchDisplay.baseRefName
                    ? t('workspacePrsS2.stackedTargetTooltip', {
                        base: branchDisplay.baseRefName,
                      })
                    : undefined
                }
              >
                {branchDisplay.text}
              </span>
            </>
          ) : null}
          {pr.author ? ` · ${pr.author}` : ''} ·{' '}
          {timeAgo(pr.updatedAt, now, language)}
        </span>
      </button>
      <div className={styles.prRowActions}>
        <a
          href={pr.url}
          target="_blank"
          rel="noopener noreferrer"
          className={styles.externalLinkBtn}
          aria-label={openLabel}
          title={openLabel}
          onClick={(event) => openExternalLink(event, pr.url)}
          data-testid={`pr-row-external-${pr.number}`}
        >
          <ExternalLinkIcon size={14} aria-hidden="true" />
        </a>
        {readOnly && linkedSessions.length === 1 && onOpenSession && (
          <button
            type="button"
            data-testid={`github-pr-linked-session-${pr.number}`}
            className={styles.linkedSessionBadge}
            title={t('workspacePrsS2.linkedSessionTitle', {
              label: linkedSessions[0]!.label,
            })}
            onClick={() => onOpenSession(linkedSessions[0]!.sessionId)}
          >
            <MessageSquareIcon size={11} />
            <span className={styles.linkedSessionLabel}>
              {t('workspacePrsS2.linkedSessionBadge', {
                label: linkedSessions[0]!.label,
              })}
            </span>
          </button>
        )}
        {readOnly && linkedSessions.length > 1 && onOpenSession && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid={`github-pr-linked-session-${pr.number}`}
                className={styles.linkedSessionBadge}
                title={t('workspacePrsS2.linkedSessionTitle', {
                  label: linkedSessions[0]!.label,
                })}
              >
                <MessageSquareIcon size={11} />
                <span className={styles.linkedSessionLabel}>
                  {t('workspacePrsS2.linkedSessionBadge', {
                    label: linkedSessions[0]!.label,
                  })}
                </span>
                <span className={styles.linkedSessionExtra}>
                  {t('workspacePrsS2.linkedSessionExtra', {
                    count: linkedSessions.length - 1,
                  })}
                </span>
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className={styles.moreMenu}>
              {linkedSessions.map((linked) => (
                <DropdownMenuItem
                  key={linked.sessionId}
                  className={styles.moreMenuItem}
                  onSelect={() => onOpenSession(linked.sessionId)}
                >
                  <MessageSquareIcon
                    size={13}
                    className={styles.moreMenuIcon}
                  />
                  <span className={styles.moreMenuText}>
                    {t('workspacePrsS2.action.jumpToSession', {
                      label: linked.label,
                    })}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {!readOnly && (
          <>
            <AutofixPrActionButton
              prNumber={pr.number}
              prUrl={pr.url}
              prState={pr.state}
              workspaceCwd={workspaceCwd}
              prominent={needsAutofixAttention}
              onTriggered={onActionTriggered}
            />
            {renderPrRowActions?.({
              pr,
              workspaceCwd,
              sessionId,
              linkedSessions,
              onOpenSession,
              onNewWorktreeSession,
              onBoundToSession,
            })}
          </>
        )}
      </div>
    </div>
  );
}

const PR_URL_PATH_PATTERN =
  /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:\/.*)?$/i;

function extractRepoSlugFromPrUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined;
    }
    const match = PR_URL_PATH_PATTERN.exec(parsed.pathname);
    if (!match) return undefined;
    // `host`, not `hostname`: a non-default port names a distinct endpoint that
    // the backend's canonicalGhRepoHost keeps, while default ports are elided.
    // Even github.com must be explicit when the workspace sets GH_HOST.
    const host = parsed.host.toLowerCase();
    const canonicalHost = host === 'www.github.com' ? 'github.com' : host;
    return `${canonicalHost}/${match[1]}/${match[2]}`;
  } catch {
    return undefined;
  }
}

function matchesTargetPullRequest(
  candidate: DaemonGitHubPullRequest,
  number: number,
  url: string | undefined,
): boolean {
  if (candidate.number !== number) return false;
  if (!url) return true;
  const targetRepo = extractRepoSlugFromPrUrl(url)?.toLowerCase();
  const candidateRepo = extractRepoSlugFromPrUrl(candidate.url)?.toLowerCase();
  if (targetRepo && candidateRepo) {
    return targetRepo === candidateRepo;
  }
  const normalize = (value: string) =>
    value.split(/[?#]/, 1)[0]!.replace(/\/+$/, '').toLowerCase();
  return normalize(candidate.url) === normalize(url);
}

function fallbackPullRequest(
  number: number,
  url?: string,
): DaemonGitHubPullRequest {
  return {
    number,
    title: '',
    url: url ?? '',
    author: '',
    headRefName: '',
    state: 'open',
    reviewDecision: null,
    checks: 'none',
    updatedAt: 0,
  };
}

type PrListQuery = DaemonGitHubPullRequestsQuery & {
  cacheMode?: 'prefer' | 'revalidate';
  ifEntryId?: string;
};

type PrListResult = DaemonGitHubPullRequestList & {
  cacheState?: 'fresh' | 'stale' | 'live';
  entryId?: string;
  remainingMs?: number;
  retryAfterMs?: number;
};

export interface GitHubPrsAdapter {
  githubPrListCache?: boolean;
  listPullRequests: (query: PrListQuery) => Promise<PrListResult>;
  listPullRequestFiles: (
    prNumber: number,
    repo?: string,
    signal?: AbortSignal,
  ) => Promise<DaemonGitHubPullRequestFiles>;
  supportsRefresh?: boolean;
  readOnly?: boolean;
  linkedSessionsByPrUrl?: ReadonlyMap<string, readonly LinkedPrSession[]>;
  activityByPrUrl?: ReadonlyMap<string, DaemonSessionPrActivity>;
}

export interface GitHubPrsContentProps {
  workspaceCwd: string;
  sessionId?: string;
  /** Open this PR detail (and its decision console) once the list loads. */
  initialPrNumber?: number;
  initialPrUrl?: string;
  onOpenSession?: (sessionId: string) => void;
  onNewWorktreeSession?: () => void;
  onSubtitleChange?: (subtitle: string | undefined) => void;
  /** Called when an in-row action starts or jumps to a session. */
  onActionTriggered?: () => void;
  /** Opens the Create PR workflow directly from the Pull Requests tab. */
  onCreatePr?: () => void;
  /** PR list/file loader. Daemon builds it from `useWorkspace`, Managed from its client. */
  adapter: GitHubPrsAdapter;
  /** Increment to force a fresh reload (e.g. after updating workspace GitHub token). */
  reloadNonce?: number;
}

const EMPTY_LINKS_MAP: ReadonlyMap<string, readonly LinkedPrSession[]> =
  new Map();
const EMPTY_ACTIVITY_MAP: ReadonlyMap<string, DaemonSessionPrActivity> =
  new Map();

/**
 * Adapter-driven Pull Requests content. Daemon-free: the per-row Daemon
 * actions and the detail decision console are injected by the Daemon
 * container; Managed renders read-only without them.
 */
export function GitHubPrsContent(props: GitHubPrsContentProps) {
  return (
    <GitHubPrsContentInner
      {...props}
      githubPrListCache={props.adapter.githubPrListCache}
      listPullRequests={props.adapter.listPullRequests}
      detailListFiles={props.adapter.listPullRequestFiles}
      decisionSupported={false}
      supportsRefresh={props.adapter.supportsRefresh ?? true}
      readOnly={props.adapter.readOnly ?? true}
      linksByPrUrl={props.adapter.linkedSessionsByPrUrl ?? EMPTY_LINKS_MAP}
      activityByPrUrl={props.adapter.activityByPrUrl ?? EMPTY_ACTIVITY_MAP}
    />
  );
}

export function GitHubPrsContentInner({
  workspaceCwd,
  sessionId,
  initialPrNumber,
  initialPrUrl,
  onOpenSession,
  onNewWorktreeSession,
  onSubtitleChange,
  onActionTriggered,
  onCreatePr,
  reloadNonce,
  githubPrListCache,
  listPullRequests,
  detailListFiles,
  decisionSupported,
  renderDecisionConsole,
  renderPrRowActions,
  supportsRefresh,
  readOnly,
  linksByPrUrl,
  stackSessions,
  onReload,
  activityByPrUrl = EMPTY_ACTIVITY_MAP,
  recordBoundSession,
}: Omit<GitHubPrsContentProps, 'adapter'> & {
  githubPrListCache?: boolean;
  listPullRequests: GitHubPrsAdapter['listPullRequests'];
  detailListFiles: GitHubPrsAdapter['listPullRequestFiles'];
  decisionSupported?: boolean;
  renderDecisionConsole?: (args: PrDecisionConsoleRenderArgs) => ReactNode;
  renderPrRowActions?: (args: PrRowActionsRenderArgs) => ReactNode;
  supportsRefresh: boolean;
  readOnly: boolean;
  stackSessions?: readonly DaemonSessionSummary[];
  onReload?: () => void;
  linksByPrUrl: ReadonlyMap<string, readonly LinkedPrSession[]>;
  activityByPrUrl?: ReadonlyMap<string, DaemonSessionPrActivity>;
  recordBoundSession?: (prUrl: string, sessionId: string) => void;
}) {
  const { t } = useI18n();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const restoreRowNumberRef = useRef<number | null>(null);
  const autofixCtx = useAutofixPrOptional();
  const watchIndex = autofixCtx?.watchIndex;

  const [list, setList] = useState<DaemonGitHubPullRequestList | null>(null);
  const [loadedQueryKey, setLoadedQueryKey] = useState<string | undefined>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<PrsLoadError | null>(null);
  const [refreshError, setRefreshError] = useState<PrsLoadError | null>(null);
  const [selectedPr, setSelectedPr] = useState<DaemonGitHubPullRequest | null>(
    () =>
      initialPrNumber !== undefined
        ? fallbackPullRequest(initialPrNumber, initialPrUrl)
        : null,
  );
  const [selectedPrRepo, setSelectedPrRepo] = useState<string | undefined>(
    () =>
      initialPrNumber !== undefined
        ? extractRepoSlugFromPrUrl(initialPrUrl)
        : undefined,
  );
  const [now, setNow] = useState(Date.now() / 1000);

  const [stateFilter, setStateFilter] = useState<GitHubPrStateFilter>('open');
  const [quickFilter, setQuickFilter] = useState<GitHubPrQuickFilter>('all');
  const [sortOrder, setSortOrder] = useState<GitHubPrSortOrder>('updated');
  const [searchInput, setSearchInput] = useState('');
  const [committedSearch, setCommittedSearch] = useState<string | undefined>(
    undefined,
  );
  const committedSearchRef = useRef<string | undefined>(undefined);
  const [limit, setLimit] = useState(PR_LIST_DEFAULT_LIMIT);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listRef = useRef<DaemonGitHubPullRequestList | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastWorkspaceRef = useRef<string | null>(null);
  const targetKey =
    initialPrNumber !== undefined
      ? `${initialPrNumber}:${initialPrUrl ?? ''}`
      : undefined;
  const resolvedTargetKeyRef = useRef<string | null>(targetKey ?? null);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() / 1000), 60_000);
    return () => clearInterval(id);
  }, []);

  useEffect(
    () => () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
      }
    },
    [],
  );

  const serverAuthor = quickFilter === 'mine' ? '@me' : undefined;

  const commitServerSearch = (nextRaw: string) => {
    const nextSearch = sanitizeServerSearchQuery(nextRaw);
    if (nextSearch === committedSearchRef.current) return;
    committedSearchRef.current = nextSearch;
    setCommittedSearch(nextSearch);
    setLimit(PR_LIST_DEFAULT_LIMIT);
  };

  const handleSearchInputChange = (nextValue: string) => {
    setSearchInput(nextValue);
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (!nextValue.trim()) {
      commitServerSearch('');
      return;
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      if (entryRef.current && Date.now() >= entryRef.current.expires) return;
      commitServerSearch(nextValue);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleSearchSubmit = () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    commitServerSearch(searchInput);
  };

  const handleStateFilterChange = (nextState: GitHubPrStateFilter) => {
    if (nextState === stateFilter) return;
    setStateFilter(nextState);
    setLimit(PR_LIST_DEFAULT_LIMIT);
    if (
      nextState !== 'open' &&
      (quickFilter === 'draft' || quickFilter === 'ready_to_merge')
    ) {
      setQuickFilter('all');
    }
  };

  const handleQuickFilterChange = (nextFilter: GitHubPrQuickFilter) => {
    if (nextFilter === quickFilter) return;
    const authorChanged = (quickFilter === 'mine') !== (nextFilter === 'mine');
    setQuickFilter(nextFilter);
    if (authorChanged) setLimit(PR_LIST_DEFAULT_LIMIT);
  };

  const handleResetFilters = () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setSearchInput('');
    committedSearchRef.current = undefined;
    setCommittedSearch(undefined);
    setQuickFilter('all');
    setStateFilter('open');
    setSortOrder('updated');
    setLimit(PR_LIST_DEFAULT_LIMIT);
  };

  const hasExplicitQuery =
    stateFilter !== 'open' ||
    serverAuthor !== undefined ||
    committedSearch !== undefined ||
    limit !== PR_LIST_DEFAULT_LIMIT;
  const currentListQueryKey = [
    workspaceCwd,
    stateFilter,
    serverAuthor ?? '',
    committedSearch ?? '',
    limit,
  ].join('\u0000');
  const listedPrsComplete =
    loading ||
    loadedQueryKey !== currentListQueryKey ||
    list?.workspaceCwd !== workspaceCwd ||
    list.available !== true
      ? false
      : list.truncated === true ||
          serverAuthor !== undefined ||
          committedSearch !== undefined ||
          stateFilter !== 'open'
        ? undefined
        : true;
  const negotiated =
    githubPrListCache === true && !hasExplicitQuery && limit === 30;
  const [entry, setEntry] = useState<{
    id: string;
    expires: number;
    revalidate: boolean;
  }>();
  const entryRef = useRef<typeof entry>(undefined);
  const [background, setBackground] = useState(false);
  const [timedOut, setTimedOut] = useState(false);
  const [expired, setExpired] = useState(false);
  const restoreFocus = useRef(false);
  const hasClearableViewRef = useRef(false);
  const selectedPrRef = useRef(selectedPr);
  const searchPaused = useRef(false);
  useLayoutEffect(() => {
    if (searchPaused.current && !selectedPr && list?.available) {
      searchPaused.current = false;
      handleSearchInputChange(searchInput);
    }
  });

  const clearView = useCallback((preserveSearch = false, willCommit = true) => {
    if (!preserveSearch) {
      searchPaused.current = false;
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    }
    if (willCommit || hasClearableViewRef.current) {
      const active = getShadowAwareActiveElement(contentRef.current);
      if (contentRef.current?.contains(active)) restoreFocus.current = true;
    }
    restoreRowNumberRef.current = null;
    setSelectedPr(null);
    setSelectedPrRepo(undefined);
    entryRef.current = undefined;
    setEntry(undefined);
    listRef.current = null;
    setList(null);
    setRefreshError(null);
    setTimedOut(false);
    setBackground(false);
    setRefreshing(false);
  }, []);

  useLayoutEffect(() => {
    selectedPrRef.current = selectedPr;
    hasClearableViewRef.current =
      list !== null ||
      entry !== undefined ||
      selectedPr !== null ||
      selectedPrRepo !== undefined ||
      error !== null ||
      expired ||
      refreshError !== null ||
      timedOut ||
      background ||
      refreshing ||
      !loading;
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    const root = contentRef.current;
    if (root && isFocusUnclaimed(root.getRootNode())) {
      (
        root.querySelector<HTMLElement>(
          '[data-testid="github-prs-retry"], [data-testid="github-prs-refresh"]',
        ) ?? root
      ).focus();
    }
  });

  const searchScope = useRef({ workspaceCwd, listPullRequests });
  useLayoutEffect(() => {
    if (!githubPrListCache) return;
    clearView(
      searchScope.current.workspaceCwd === workspaceCwd &&
        searchScope.current.listPullRequests === listPullRequests,
      false,
    );
    searchScope.current = { workspaceCwd, listPullRequests };
    setExpired(false);
    setError(null);
    setLoading(true);
    return () => abortRef.current?.abort();
  }, [
    githubPrListCache,
    negotiated,
    clearView,
    listPullRequests,
    workspaceCwd,
  ]);

  const loadPullRequests = useCallback(
    (mode: 'query' | 'refresh' | 'revalidate') => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (lastWorkspaceRef.current !== workspaceCwd) {
        lastWorkspaceRef.current = workspaceCwd;
        listRef.current = null;
        setList(null);
      }
      const started = Date.now();
      if (mode === 'refresh' && entryRef.current?.revalidate) {
        entryRef.current = { ...entryRef.current, revalidate: false };
        setEntry(entryRef.current);
      }
      const current = entryRef.current;
      const ifEntryId =
        negotiated && mode !== 'query' && current && current.expires > started
          ? current.id
          : undefined;
      setBackground(mode === 'revalidate');
      setTimedOut(false);
      setExpired(false);
      if (mode !== 'query') {
        if (listRef.current === null) {
          setLoading(true);
          setRefreshing(false);
          setError(null);
          setRefreshError(null);
        } else {
          setRefreshing(true);
          setRefreshError(null);
        }
      } else {
        setLoading(true);
        setRefreshing(false);
        setError(null);
        setRefreshError(null);
      }

      const requestedQueryKey = [
        workspaceCwd,
        stateFilter,
        serverAuthor ?? '',
        committedSearch ?? '',
        limit,
      ].join('\u0000');
      const query: PrListQuery = {
        ...(negotiated
          ? {
              state: 'open',
              limit: 30,
              cacheMode: mode === 'revalidate' ? 'revalidate' : 'prefer',
              ...(ifEntryId ? { ifEntryId } : {}),
            }
          : {}),
        ...(hasExplicitQuery
          ? {
              state: stateFilter,
              ...(serverAuthor !== undefined ? { author: serverAuthor } : {}),
              ...(committedSearch !== undefined
                ? { search: committedSearch }
                : {}),
              limit,
            }
          : {}),
        ...(mode === 'refresh' && supportsRefresh ? { refresh: true } : {}),
        signal: controller.signal,
      };

      void listPullRequests(query)
        .then((result) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          if (negotiated) {
            const { entryId, remainingMs, cacheState } = result;
            if (
              result.available &&
              (!cacheState ||
                !Number.isFinite(result.fetchedAt) ||
                (cacheState !== 'live' && !entryId) ||
                (entryId
                  ? !Number.isFinite(remainingMs)
                  : remainingMs !== undefined))
            ) {
              throw new Error('Invalid managed PR list');
            }
            if (!result.available || !entryId || searchPaused.current) {
              clearView(result.available);
            } else {
              setTimedOut(false);
              if (
                contentRef.current?.contains(
                  getShadowAwareActiveElement(contentRef.current),
                )
              ) {
                restoreFocus.current = true;
              }
              setSelectedPr((prev) =>
                prev &&
                result.pullRequests.some((p) => p.number === prev.number)
                  ? prev
                  : null,
              );
              if (
                selectedPrRef.current &&
                !result.pullRequests.some(
                  (p) => p.number === selectedPrRef.current?.number,
                )
              ) {
                setSelectedPrRepo(undefined);
              }
            }
            if (result.available && entryId && remainingMs !== undefined) {
              const next = {
                id: entryId,
                expires: started + remainingMs,
                revalidate:
                  mode === 'query' &&
                  cacheState === 'stale' &&
                  !result.retryAfterMs,
              };
              if (next.expires <= Date.now()) {
                clearView();
                setExpired(true);
                setLoading(false);
                return;
              }
              entryRef.current = next;
              setEntry(next);
            }
            setBackground(false);
          }
          listRef.current = result;
          setList(result);
          setLoadedQueryKey(requestedQueryKey);
          setSelectedPr((prev) => {
            if (!prev) return prev;
            const updated = result.pullRequests.find((candidate) =>
              matchesTargetPullRequest(
                candidate,
                prev.number,
                prev.url || undefined,
              ),
            );
            return updated ?? prev;
          });
          setNow(Date.now() / 1000);
          setError(null);
          setRefreshError(null);
          setLoading(false);
          setRefreshing(false);
        })
        .catch((err: unknown) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          if (negotiated) {
            if (
              err instanceof ManagedPrListTimeout &&
              current &&
              current === entryRef.current &&
              ifEntryId === err.retainEntryId
            ) {
              const expires = Math.min(
                current.expires,
                started + err.remainingMs,
              );
              if (expires > Date.now()) {
                const retained = { ...current, expires, revalidate: false };
                entryRef.current = retained;
                setEntry(retained);
                setTimedOut(true);
                setBackground(false);
                setRefreshing(false);
                return;
              }
            }
            clearView();
          }
          const parsed = parsePrsLoadError(err);
          if (listRef.current !== null) {
            setRefreshError(parsed);
          } else {
            setError(parsed);
          }
          setLoading(false);
          setRefreshing(false);
        });
    },
    [
      clearView,
      negotiated,
      hasExplicitQuery,
      committedSearch,
      limit,
      listPullRequests,
      serverAuthor,
      stateFilter,
      supportsRefresh,
      workspaceCwd,
    ],
  );

  useEffect(() => {
    if (!entry || entry !== entryRef.current) return;
    let pending = entry.revalidate;
    const expire = () => {
      if (entry !== entryRef.current) return;
      abortRef.current?.abort();
      clearView();
      setExpired(true);
      setLoading(false);
    };
    const check = () => {
      if (entry !== entryRef.current) return;
      if (Date.now() >= entry.expires) expire();
      else if (pending && !document.hidden) {
        pending = false;
        loadPullRequests('revalidate');
      }
    };
    const timer = setTimeout(expire, Math.max(0, entry.expires - Date.now()));
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    check();
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [entry, clearView, loadPullRequests]);

  const lastReloadNonceRef = useRef(reloadNonce ?? 0);
  useEffect(() => {
    const next = reloadNonce ?? 0;
    if (next === lastReloadNonceRef.current) return;
    lastReloadNonceRef.current = next;
    loadPullRequests('refresh');
  }, [reloadNonce, loadPullRequests]);

  useEffect(() => {
    loadPullRequests('query');
    return () => {
      requestSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadPullRequests]);

  useEffect(() => {
    if (targetKey === undefined) {
      resolvedTargetKeyRef.current = null;
      return;
    }
    if (resolvedTargetKeyRef.current === targetKey) return;
    resolvedTargetKeyRef.current = targetKey;
    const found = listRef.current?.available
      ? listRef.current.pullRequests.find((candidate) =>
          matchesTargetPullRequest(candidate, initialPrNumber!, initialPrUrl),
        )
      : undefined;
    setSelectedPr(found ?? fallbackPullRequest(initialPrNumber!, initialPrUrl));
    setSelectedPrRepo(extractRepoSlugFromPrUrl(initialPrUrl));
  }, [initialPrNumber, initialPrUrl, targetKey]);

  useEffect(() => {
    if (initialPrNumber === undefined || !list?.available) return;
    const found = list.pullRequests.find((candidate) =>
      matchesTargetPullRequest(candidate, initialPrNumber, initialPrUrl),
    );
    if (!found) return;
    setSelectedPr((prev) =>
      prev && prev.number === initialPrNumber && !prev.title ? found : prev,
    );
  }, [initialPrNumber, initialPrUrl, list]);

  useEffect(() => {
    if (selectedPr) return;
    const number = restoreRowNumberRef.current;
    if (number === null) return;
    restoreRowNumberRef.current = null;
    contentRef.current
      ?.querySelector<HTMLButtonElement>(`[data-testid="pr-row-${number}"]`)
      ?.focus();
  }, [selectedPr]);

  const rawPullRequests = useMemo(
    () =>
      list?.available
        ? enrichGitHubPullRequestsWithActivity(
            list.pullRequests,
            activityByPrUrl,
          )
        : [],
    [activityByPrUrl, list],
  );
  const counts = useMemo(
    () => computePrQuickFilterCounts(rawPullRequests, watchIndex),
    [rawPullRequests, watchIndex],
  );
  const localSearch = useMemo(() => {
    const sanitized = sanitizeServerSearchQuery(searchInput);
    if (
      sanitized !== undefined &&
      committedSearch !== undefined &&
      sanitized === committedSearch
    ) {
      return '';
    }
    return searchInput;
  }, [searchInput, committedSearch]);
  const visiblePullRequests = useMemo(
    () =>
      filterAndSortPullRequests(rawPullRequests, {
        search: localSearch,
        quickFilter,
        sortOrder,
        watchIndex,
      }),
    [rawPullRequests, localSearch, quickFilter, sortOrder, watchIndex],
  );

  const isDefaultView =
    stateFilter === 'open' &&
    quickFilter === 'all' &&
    !searchInput.trim() &&
    committedSearch === undefined;

  const subtitle = !list?.available
    ? undefined
    : isDefaultView
      ? t('githubPrs.subtitle', { count: rawPullRequests.length })
      : visiblePullRequests.length !== rawPullRequests.length
        ? t('workspacePrsS2.subtitleFiltered', {
            visible: visiblePullRequests.length,
            total: rawPullRequests.length,
          })
        : t('workspacePrsS2.subtitleStateCount', {
            count: visiblePullRequests.length,
            state: t(`workspacePrsS2.state.${stateFilter}`),
          });

  useLayoutEffect(() => {
    if (selectedPr) {
      onSubtitleChange?.(`#${selectedPr.number}`);
      return;
    }
    onSubtitleChange?.(subtitle);
  }, [selectedPr, subtitle, onSubtitleChange]);

  const handleRefresh = useCallback(() => {
    loadPullRequests('refresh');
    onReload?.();
  }, [loadPullRequests, onReload]);

  const notice =
    timedOut || background ? (
      <div role="status" className="text-xs text-muted-foreground">
        {timedOut ? t('managed.prListTimeout') : t('githubPrs.refreshing')}
      </div>
    ) : null;
  if (selectedPr) {
    return (
      <div className={styles.content} ref={contentRef}>
        {notice}
        <GitHubPrDetailViewContent
          pr={selectedPr}
          stackSessions={stackSessions}
          listedPrs={
            list?.workspaceCwd === workspaceCwd ? list.pullRequests : undefined
          }
          listedPrsComplete={listedPrsComplete}
          workspaceCwd={workspaceCwd}
          repo={selectedPrRepo}
          now={now}
          listFiles={detailListFiles}
          cancelFileRequest={negotiated}
          decisionSupported={decisionSupported ?? false}
          renderDecisionConsole={renderDecisionConsole}
          readOnly={readOnly}
          onBack={() => {
            restoreRowNumberRef.current = selectedPr.number;
            setSelectedPr(null);
            setSelectedPrRepo(undefined);
          }}
          onActionTriggered={onActionTriggered}
          onDecisionMutated={handleRefresh}
        />
      </div>
    );
  }

  const showNewPrButton =
    Boolean(onCreatePr) && error === null && list?.available === true;
  const showFilterBar =
    error?.kind !== 'cli_unavailable' &&
    !(list !== null && !list.available) &&
    (list !== null || !isDefaultView || (negotiated && loading));

  let body: ReactNode;
  if (loading && list === null) {
    body = <div className={styles.placeholder}>{t('githubPrs.loading')}</div>;
  } else if (expired) {
    body = (
      <GitHubPrsErrorState
        error={{ kind: 'failed', detail: t('managed.prListExpired') }}
        onRetry={handleRefresh}
      />
    );
  } else if (error && list === null) {
    body = <GitHubPrsErrorState error={error} onRetry={handleRefresh} />;
  } else if (!list || !list.available) {
    body = (
      <div className={styles.placeholder}>{t('githubPrs.unavailable')}</div>
    );
  } else if (rawPullRequests.length === 0) {
    body = (
      <div className={styles.placeholder}>
        {isDefaultView ? (
          t('githubPrs.empty')
        ) : (
          <div className={styles.emptyFiltered}>
            <span>
              {quickFilter === 'all' && !searchInput.trim()
                ? t('workspacePrsS2.emptyState', {
                    state: t(`workspacePrsS2.state.${stateFilter}`),
                  })
                : t('workspacePrsS2.emptyFiltered')}
            </span>
            <button
              type="button"
              className={styles.resetFiltersBtn}
              onClick={handleResetFilters}
            >
              {t('workspacePrsS2.resetFilters')}
            </button>
          </div>
        )}
      </div>
    );
  } else if (visiblePullRequests.length === 0) {
    body = (
      <div className={styles.placeholder}>
        <div className={styles.emptyFiltered}>
          <span>{t('workspacePrsS2.emptyFiltered')}</span>
          <button
            type="button"
            className={styles.resetFiltersBtn}
            onClick={handleResetFilters}
          >
            {t('workspacePrsS2.resetFilters')}
          </button>
        </div>
      </div>
    );
  } else {
    body = (
      <div className={styles.prList}>
        {visiblePullRequests.map((pr) => (
          <PullRequestRow
            key={pr.number}
            pr={pr}
            now={now}
            workspaceCwd={workspaceCwd}
            sessionId={sessionId}
            linkedSessions={findLinkedSessionsForPr(linksByPrUrl, pr.url)}
            readOnly={readOnly}
            renderPrRowActions={renderPrRowActions}
            onOpenSession={onOpenSession}
            onNewWorktreeSession={onNewWorktreeSession}
            onBoundToSession={recordBoundSession}
            onOpenDetail={(pr) => {
              if (negotiated && debounceTimerRef.current !== null) {
                searchPaused.current = true;
                clearTimeout(debounceTimerRef.current);
                debounceTimerRef.current = null;
              }
              setSelectedPr(pr);
              setSelectedPrRepo(undefined);
            }}
            onActionTriggered={onActionTriggered}
          />
        ))}
      </div>
    );
  }

  return (
    <div
      className={styles.content}
      ref={contentRef}
      tabIndex={githubPrListCache ? -1 : undefined}
    >
      {showFilterBar && (
        <GitHubPrsFilterBar
          searchInput={searchInput}
          onSearchInputChange={handleSearchInputChange}
          onSearchSubmit={handleSearchSubmit}
          stateFilter={stateFilter}
          onStateFilterChange={handleStateFilterChange}
          quickFilter={quickFilter}
          onQuickFilterChange={handleQuickFilterChange}
          sortOrder={sortOrder}
          onSortOrderChange={setSortOrder}
          counts={list ? counts : undefined}
          truncated={Boolean(list?.truncated)}
          loadedCount={rawPullRequests.length}
          limit={list?.limit ?? limit}
          loading={loading}
          onLoadMore={setLimit}
        />
      )}
      {notice}
      {list?.available ? (
        <GitHubPrsToolbar
          fetchedAt={list.fetchedAt}
          refreshing={refreshing && !background}
          refreshError={refreshError}
          canRefresh={supportsRefresh}
          onRefresh={handleRefresh}
          leadingAction={
            showNewPrButton ? (
              <button
                type="button"
                className={styles.newPrBtn}
                onClick={onCreatePr}
                data-testid="prs-new-pr-button"
              >
                <PlusIcon size={14} aria-hidden="true" />
                <span>{t('gitPrCreate.newPrButton')}</span>
              </button>
            ) : undefined
          }
        />
      ) : null}
      {body}
    </div>
  );
}
