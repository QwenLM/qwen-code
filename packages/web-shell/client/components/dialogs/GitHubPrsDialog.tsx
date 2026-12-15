/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  CheckIcon,
  ClockIcon,
  GitPullRequestIcon,
  GitPullRequestDraftIcon,
  XIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestChecks,
  DaemonGitHubPullRequestList,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { timeAgo } from '../../utils/timeAgo';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import {
  GitHubPrsErrorState,
  GitHubPrsToolbar,
  parsePrsLoadError,
  type PrsLoadError,
} from './GitHubPrsToolbar';
import styles from './GitHubPrsDialog.module.css';

function ChecksIcon({ checks }: { checks: DaemonGitHubPullRequestChecks }) {
  const { t } = useI18n();
  switch (checks) {
    case 'passing':
      return (
        <span
          className={styles.checksPassing}
          title={t('githubPrs.checksPassing')}
        >
          <CheckIcon size={12} />
        </span>
      );
    case 'failing':
      return (
        <span
          className={styles.checksFailing}
          title={t('githubPrs.checksFailing')}
        >
          <XIcon size={12} />
        </span>
      );
    case 'pending':
      return (
        <span
          className={styles.checksPending}
          title={t('githubPrs.checksPending')}
        >
          <ClockIcon size={12} />
        </span>
      );
    default:
      return null;
  }
}

function PullRequestRow({
  pr,
  now,
  workspaceCwd,
  onActionTriggered,
}: {
  pr: DaemonGitHubPullRequest;
  now: number;
  workspaceCwd: string;
  onActionTriggered?: () => void;
}) {
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const StateIcon =
    pr.state === 'draft' ? GitPullRequestDraftIcon : GitPullRequestIcon;
  const reviewBadge =
    pr.reviewDecision === 'approved' ? (
      <span className={`${styles.badge} ${styles.badgeApproved}`}>
        {t('githubPrs.reviewApproved')}
      </span>
    ) : pr.reviewDecision === 'changes_requested' ? (
      <span className={`${styles.badge} ${styles.badgeChanges}`}>
        {t('githubPrs.reviewChanges')}
      </span>
    ) : pr.reviewDecision === 'review_required' ? (
      <span className={`${styles.badge} ${styles.badgeReviewRequired}`}>
        {t('githubPrs.reviewRequired')}
      </span>
    ) : null;
  const needsAutofixAttention =
    pr.checks === 'failing' || pr.reviewDecision === 'changes_requested';
  const hasChecks =
    pr.checks === 'passing' ||
    pr.checks === 'failing' ||
    pr.checks === 'pending';

  return (
    <div className={styles.prRow} data-testid={`github-pr-row-${pr.number}`}>
      <a
        href={pr.url}
        target="_blank"
        rel="noopener noreferrer"
        className={styles.prMain}
        aria-label={t('githubPrs.open', { number: pr.number })}
        onClick={(event) => openExternalLink(event, pr.url)}
      >
        <span className={styles.prLine}>
          <StateIcon
            size={12}
            className={
              pr.state === 'draft' ? styles.stateDraft : styles.stateOpen
            }
          />
          <span className={styles.prTitle}>{pr.title}</span>
          {(reviewBadge || hasChecks) && (
            <span className={styles.prStatus}>
              {reviewBadge}
              <ChecksIcon checks={pr.checks} />
            </span>
          )}
        </span>
        <span className={styles.prMeta}>
          #{pr.number} · {pr.headRefName}
          {pr.author ? ` · ${pr.author}` : ''} ·{' '}
          {timeAgo(pr.updatedAt, now, language)}
        </span>
      </a>
      <div className={styles.prRowActions}>
        <AutofixPrActionButton
          prNumber={pr.number}
          prUrl={pr.url}
          prState={pr.state}
          workspaceCwd={workspaceCwd}
          prominent={needsAutofixAttention}
          onTriggered={onActionTriggered}
        />
      </div>
    </div>
  );
}

export function GitHubPrsContent({
  workspaceCwd,
  onSubtitleChange,
  onActionTriggered,
}: {
  workspaceCwd: string;
  onSubtitleChange?: (subtitle: string | undefined) => void;
  onActionTriggered?: () => void;
}) {
  const { client, capabilities } = useWorkspace();
  const supportsRefresh =
    capabilities?.features?.includes('workspace_github_prs_refresh') === true;
  const { t } = useI18n();
  const [list, setList] = useState<DaemonGitHubPullRequestList | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<PrsLoadError | null>(null);
  const [refreshError, setRefreshError] = useState<PrsLoadError | null>(null);
  const [now, setNow] = useState(() => Date.now() / 1000);
  const listRef = useRef<DaemonGitHubPullRequestList | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() / 1000), 60_000);
    return () => clearInterval(id);
  }, []);

  const loadPullRequests = useCallback(
    (mode: 'initial' | 'refresh') => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (mode === 'initial') {
        listRef.current = null;
        setList(null);
        setLoading(true);
        setRefreshing(false);
        setError(null);
        setRefreshError(null);
      } else if (listRef.current === null) {
        setLoading(true);
        setRefreshing(false);
        setError(null);
        setRefreshError(null);
      } else {
        setRefreshing(true);
        setRefreshError(null);
      }

      const options =
        mode === 'refresh' && supportsRefresh
          ? { refresh: true, signal: controller.signal }
          : { signal: controller.signal };

      void client
        .workspaceByCwd(workspaceCwd)
        .workspaceGitHubPullRequests(options)
        .then((result) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          listRef.current = result;
          setList(result);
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
    [client, supportsRefresh, workspaceCwd],
  );

  useEffect(() => {
    loadPullRequests('initial');
    return () => {
      requestSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadPullRequests]);

  const subtitle = list?.available
    ? t('githubPrs.subtitle', { count: list.pullRequests.length })
    : undefined;

  useEffect(() => {
    onSubtitleChange?.(subtitle);
  }, [onSubtitleChange, subtitle]);

  const handleRefresh = useCallback(() => {
    loadPullRequests('refresh');
  }, [loadPullRequests]);

  let body: ReactNode;
  if (loading && !list) {
    body = <div className={styles.placeholder}>{t('githubPrs.loading')}</div>;
  } else if (error && !list) {
    body = <GitHubPrsErrorState error={error} onRetry={handleRefresh} />;
  } else if (!list || !list.available) {
    body = (
      <div className={styles.placeholder}>{t('githubPrs.unavailable')}</div>
    );
  } else {
    body = (
      <>
        <GitHubPrsToolbar
          fetchedAt={list.fetchedAt}
          refreshing={refreshing}
          refreshError={refreshError}
          canRefresh={supportsRefresh}
          onRefresh={handleRefresh}
        />
        {list.pullRequests.length === 0 ? (
          <div className={styles.placeholder}>{t('githubPrs.empty')}</div>
        ) : (
          <div className={styles.prList}>
            {list.pullRequests.map((pr) => (
              <PullRequestRow
                key={pr.number}
                pr={pr}
                now={now}
                workspaceCwd={workspaceCwd}
                onActionTriggered={onActionTriggered}
              />
            ))}
          </div>
        )}
      </>
    );
  }

  return <div className={styles.content}>{body}</div>;
}
