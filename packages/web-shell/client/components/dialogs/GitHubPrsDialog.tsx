/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  CheckIcon,
  ClockIcon,
  ExternalLinkIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  PlusIcon,
  XIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestList,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { getDaemonErrorCode } from '../../daemon/session/session-context';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { timeAgo } from '../../utils/timeAgo';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import { GitHubPrDetailView } from './GitHubPrDetailView';
import styles from './GitHubPrsDialog.module.css';

function ReviewBadge({
  decision,
}: {
  decision: DaemonGitHubPullRequest['reviewDecision'];
}) {
  const { t } = useI18n();
  if (!decision) return null;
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
  return (
    <span className={`${styles.badge} ${styles.badgeReviewRequired}`}>
      {t('githubPrs.reviewRequired')}
    </span>
  );
}

function ChecksIcon({ checks }: { checks: DaemonGitHubPullRequest['checks'] }) {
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

/**
 * Pull requests tab content rendered inside {@link GitDialog}.
 *
 * Clicking a PR row opens an in-app detail view with lazy-loaded changed files;
 * each row also keeps a direct external link icon button to GitHub.
 */
export function GitHubPrsContent({
  workspaceCwd,
  gitCwd,
  gitSessionId,
  onSubtitleChange,
  onActionTriggered,
  onCreatePr,
}: {
  workspaceCwd: string;
  gitCwd?: string;
  gitSessionId?: string;
  onSubtitleChange?: (subtitle: string | undefined) => void;
  /** Called when an in-row action starts or jumps to a session. */
  onActionTriggered?: () => void;
  /** Opens the Create PR workflow directly from the Pull Requests tab. */
  onCreatePr?: () => void;
}) {
  const { client } = useWorkspace();
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const restoreRowNumberRef = useRef<number | null>(null);
  const [list, setList] = useState<DaemonGitHubPullRequestList | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<
    null | 'github_cli_unavailable' | 'other'
  >(null);
  const [selectedPr, setSelectedPr] = useState<DaemonGitHubPullRequest | null>(
    null,
  );
  const [now, setNow] = useState(() => Date.now() / 1000);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() / 1000), 60_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailure(null);
    setList(null);
    setSelectedPr(null);
    client
      .workspaceByCwd(workspaceCwd)
      .workspaceGitHubPullRequests()
      .then((res) => {
        if (cancelled) return;
        setList(res);
        setNow(Date.now() / 1000);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setFailure(
          getDaemonErrorCode(err) === 'github_cli_unavailable'
            ? 'github_cli_unavailable'
            : 'other',
        );
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceCwd]);

  useEffect(() => {
    if (selectedPr) {
      onSubtitleChange?.(`#${selectedPr.number}`);
      return;
    }
    const subtitle =
      list && list.available
        ? t('githubPrs.subtitle', { count: list.pullRequests.length })
        : undefined;
    onSubtitleChange?.(subtitle);
  }, [selectedPr, list, onSubtitleChange, t]);

  useEffect(() => {
    if (selectedPr) return;
    const number = restoreRowNumberRef.current;
    if (number === null) return;
    restoreRowNumberRef.current = null;
    contentRef.current
      ?.querySelector<HTMLButtonElement>(`[data-testid="pr-row-${number}"]`)
      ?.focus();
  }, [selectedPr]);

  if (selectedPr) {
    return (
      <div className={styles.content} ref={contentRef}>
        <GitHubPrDetailView
          pr={selectedPr}
          workspaceCwd={workspaceCwd}
          gitCwd={gitCwd}
          gitSessionId={gitSessionId}
          now={now}
          onBack={() => {
            restoreRowNumberRef.current = selectedPr.number;
            setSelectedPr(null);
          }}
          onActionTriggered={onActionTriggered}
        />
      </div>
    );
  }

  const showNewPrButton =
    Boolean(onCreatePr) &&
    !loading &&
    failure === null &&
    list?.available === true;

  return (
    <div className={styles.content} ref={contentRef}>
      {showNewPrButton && (
        <div className={styles.toolbar}>
          <button
            type="button"
            className={styles.newPrBtn}
            onClick={onCreatePr}
            data-testid="prs-new-pr-button"
          >
            <PlusIcon size={14} aria-hidden="true" />
            <span>{t('gitPrCreate.newPrButton')}</span>
          </button>
        </div>
      )}
      {loading ? (
        <div className={styles.placeholder}>{t('githubPrs.loading')}</div>
      ) : failure ? (
        <div className={styles.placeholder}>
          {failure === 'github_cli_unavailable'
            ? t('githubPrs.cliUnavailable')
            : t('githubPrs.error')}
        </div>
      ) : !list || !list.available ? (
        <div className={styles.placeholder}>{t('githubPrs.unavailable')}</div>
      ) : list.pullRequests.length === 0 ? (
        <div className={styles.placeholder}>{t('githubPrs.empty')}</div>
      ) : (
        <div className={styles.prList}>
          {list.pullRequests.map((pr) => {
            const meta = [
              `#${pr.number}`,
              pr.headRefName,
              pr.author,
              timeAgo(pr.updatedAt, now, language),
            ]
              .filter(Boolean)
              .join(' · ');
            const needsAutofixAttention =
              pr.checks === 'failing' ||
              pr.reviewDecision === 'changes_requested';
            return (
              <div key={pr.number} className={styles.prRow}>
                <button
                  type="button"
                  className={styles.prMain}
                  onClick={() => setSelectedPr(pr)}
                  data-testid={`pr-row-${pr.number}`}
                >
                  <div className={styles.prLine}>
                    {pr.state === 'merged' ? (
                      <GitMergeIcon
                        size={14}
                        className={styles.stateMerged}
                        aria-hidden="true"
                      />
                    ) : pr.state === 'closed' ? (
                      <GitPullRequestClosedIcon
                        size={14}
                        className={styles.stateClosed}
                        aria-hidden="true"
                      />
                    ) : pr.state === 'draft' ? (
                      <GitPullRequestDraftIcon
                        size={14}
                        className={styles.stateDraft}
                        aria-hidden="true"
                      />
                    ) : (
                      <GitPullRequestIcon
                        size={14}
                        className={styles.stateOpen}
                        aria-hidden="true"
                      />
                    )}
                    <span className={styles.prTitle}>{pr.title}</span>
                    <ReviewBadge decision={pr.reviewDecision} />
                    <ChecksIcon checks={pr.checks} />
                  </div>
                  <div className={styles.prMeta}>{meta}</div>
                </button>
                <div className={styles.prRowActions}>
                  <a
                    href={pr.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.externalLinkBtn}
                    aria-label={t('githubPrs.open', { number: pr.number })}
                    title={t('githubPrs.open', { number: pr.number })}
                    onClick={(event) => openExternalLink(event, pr.url)}
                    data-testid={`pr-row-external-${pr.number}`}
                  >
                    <ExternalLinkIcon size={14} aria-hidden="true" />
                  </a>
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
          })}
        </div>
      )}
    </div>
  );
}
