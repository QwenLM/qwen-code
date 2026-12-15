/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitForkIcon,
  Link2Icon,
  MessageSquareIcon,
  MoreHorizontalIcon,
} from 'lucide-react';
import type { DaemonGitHubPullRequest } from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { canonicalPrUrl } from '../../utils/pr-command';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import type { LinkedPrSession } from './github-prs-session-links';
import styles from './GitHubPrsDialog.module.css';

export interface GitHubPrRowActionsProps {
  pr: DaemonGitHubPullRequest;
  workspaceCwd: string;
  sessionId?: string;
  linkedSessions: readonly LinkedPrSession[];
  onOpenSession?: (sessionId: string) => void;
  onNewWorktreeSession?: () => void;
  onBoundToSession?: (prUrl: string, sessionId: string) => void;
}

type FeedbackState = { kind: 'ok' | 'error'; text: string } | null;

function mapPrStateForBind(
  state: DaemonGitHubPullRequest['state'],
): 'open' | 'merged' | 'closed' {
  if (state === 'merged' || state === 'closed') return state;
  return 'open';
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export function GitHubPrRowActions({
  pr,
  workspaceCwd,
  sessionId,
  linkedSessions,
  onOpenSession,
  onNewWorktreeSession,
  onBoundToSession,
}: GitHubPrRowActionsProps) {
  const { client } = useWorkspace();
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const [binding, setBinding] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackState>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const flashFeedback = (next: NonNullable<FeedbackState>) => {
    setFeedback(next);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      if (aliveRef.current) setFeedback(null);
    }, 2500);
  };

  const primarySession = linkedSessions[0];
  const extraSessionsCount = Math.max(0, linkedSessions.length - 1);
  const isBoundToCurrentSession = Boolean(
    sessionId && linkedSessions.some((item) => item.sessionId === sessionId),
  );
  const ws = client.workspaceByCwd(workspaceCwd);
  const canBindToCurrent = Boolean(
    sessionId && typeof ws.updateSessionMetadata === 'function',
  );
  const canonical = canonicalPrUrl(pr.url);

  const handleBindCurrent = async () => {
    if (!sessionId || !canBindToCurrent || binding || isBoundToCurrentSession) {
      return;
    }
    const targetUrl = canonical?.url ?? pr.url;
    setBinding(true);
    try {
      await ws.updateSessionMetadata(sessionId, {
        pr: {
          number: pr.number,
          url: targetUrl,
          state: mapPrStateForBind(pr.state),
        },
      });
      if (!aliveRef.current) return;
      onBoundToSession?.(targetUrl, sessionId);
      flashFeedback({
        kind: 'ok',
        text: t('workspacePrsS2.feedback.boundSuccess', { number: pr.number }),
      });
    } catch {
      if (!aliveRef.current) return;
      flashFeedback({
        kind: 'error',
        text: t('workspacePrsS2.feedback.bindFailed'),
      });
    } finally {
      if (aliveRef.current) setBinding(false);
    }
  };

  const handleNewWorktree = () => {
    if (!onNewWorktreeSession) return;
    const contextHint = pr.headRefName
      ? `PR #${pr.number} (${pr.headRefName}): ${pr.url}`
      : `PR #${pr.number}: ${pr.url}`;
    void copyText(contextHint);
    onNewWorktreeSession();
  };

  const handleCopy = async (value: string, okKey: string) => {
    const ok = await copyText(value);
    if (!aliveRef.current) return;
    flashFeedback(
      ok
        ? { kind: 'ok', text: t(okKey) }
        : { kind: 'error', text: t('workspacePrsS2.feedback.copyFailed') },
    );
  };

  const handleOpenGitHub = () => {
    if (!canonical) return;
    if (
      !openExternalLink(undefined, canonical.url) &&
      typeof window !== 'undefined'
    ) {
      window.open(canonical.url, '_blank', 'noopener,noreferrer');
    }
  };

  return (
    <div className={styles.rowActions}>
      {feedback && (
        <span
          role="status"
          data-testid={`github-pr-feedback-${pr.number}`}
          className={`${styles.rowFeedback}${
            feedback.kind === 'error' ? ` ${styles.rowFeedbackError}` : ''
          }`}
        >
          {feedback.text}
        </span>
      )}

      {primarySession && onOpenSession && (
        <button
          type="button"
          data-testid={`github-pr-linked-session-${pr.number}`}
          className={styles.linkedSessionBadge}
          title={t('workspacePrsS2.linkedSessionTitle', {
            label: primarySession.label,
          })}
          onClick={() => onOpenSession(primarySession.sessionId)}
        >
          <MessageSquareIcon size={11} />
          <span className={styles.linkedSessionLabel}>
            {t('workspacePrsS2.linkedSessionBadge', {
              label: primarySession.label,
            })}
          </span>
          {extraSessionsCount > 0 && (
            <span className={styles.linkedSessionExtra}>
              {t('workspacePrsS2.linkedSessionExtra', {
                count: extraSessionsCount,
              })}
            </span>
          )}
        </button>
      )}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            data-testid={`github-pr-more-actions-${pr.number}`}
            className={styles.moreBtn}
            aria-label={t('workspacePrsS2.moreActions', { number: pr.number })}
          >
            <MoreHorizontalIcon size={14} />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={styles.moreMenu}>
          {onOpenSession &&
            linkedSessions.slice(0, 3).map((linked) => (
              <DropdownMenuItem
                key={linked.sessionId}
                className={styles.moreMenuItem}
                onSelect={() => onOpenSession(linked.sessionId)}
              >
                <MessageSquareIcon size={13} className={styles.moreMenuIcon} />
                <span className={styles.moreMenuText}>
                  {t('workspacePrsS2.action.jumpToSession', {
                    label: linked.label,
                  })}
                </span>
              </DropdownMenuItem>
            ))}

          {onNewWorktreeSession && (
            <DropdownMenuItem
              className={styles.moreMenuItem}
              onSelect={handleNewWorktree}
            >
              <GitForkIcon size={13} className={styles.moreMenuIcon} />
              <span className={styles.moreMenuText}>
                {t('workspacePrsS2.action.newWorktreeSession')}
              </span>
            </DropdownMenuItem>
          )}

          {canBindToCurrent && (
            <DropdownMenuItem
              className={styles.moreMenuItem}
              disabled={binding || isBoundToCurrentSession}
              onSelect={() => {
                void handleBindCurrent();
              }}
            >
              {isBoundToCurrentSession ? (
                <CheckIcon size={13} className={styles.moreMenuIcon} />
              ) : (
                <Link2Icon size={13} className={styles.moreMenuIcon} />
              )}
              <span className={styles.moreMenuText}>
                {binding
                  ? t('workspacePrsS2.action.binding')
                  : isBoundToCurrentSession
                    ? t('workspacePrsS2.action.boundToCurrentSession')
                    : t('workspacePrsS2.action.bindToCurrentSession')}
              </span>
            </DropdownMenuItem>
          )}

          {((onOpenSession && linkedSessions.length > 0) ||
            onNewWorktreeSession ||
            canBindToCurrent) && <DropdownMenuSeparator />}

          <DropdownMenuItem
            className={styles.moreMenuItem}
            onSelect={() => {
              void handleCopy(pr.url, 'workspacePrsS2.feedback.copiedUrl');
            }}
          >
            <CopyIcon size={13} className={styles.moreMenuIcon} />
            <span className={styles.moreMenuText}>
              {t('workspacePrsS2.action.copyUrl')}
            </span>
          </DropdownMenuItem>

          {pr.headRefName && (
            <DropdownMenuItem
              className={styles.moreMenuItem}
              onSelect={() => {
                void handleCopy(
                  pr.headRefName,
                  'workspacePrsS2.feedback.copiedBranch',
                );
              }}
            >
              <GitBranchIcon size={13} className={styles.moreMenuIcon} />
              <span className={styles.moreMenuText}>
                {t('workspacePrsS2.action.copyBranch')}
              </span>
            </DropdownMenuItem>
          )}

          {canonical && (
            <DropdownMenuItem
              className={styles.moreMenuItem}
              onSelect={handleOpenGitHub}
            >
              <ExternalLinkIcon size={13} className={styles.moreMenuIcon} />
              <span className={styles.moreMenuText}>
                {t('workspacePrsS2.action.openOnGitHub')}
              </span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
