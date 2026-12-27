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
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react';
import type { DaemonGitHubPrRecentComment } from '@qwen-code/sdk/daemon';
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  MessageSquarePlusIcon,
  RefreshCwIcon,
  ReplyIcon,
  RotateCcwIcon,
  SendIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { timeAgo } from '../../utils/timeAgo';
import { Markdown } from '../messages/Markdown';
import { extractPrActionErrorMessage } from '../sidebar/session-pr-actions';
import { PrReactionBar } from './PrReactionBar';
import {
  createPrPanelDraftStore,
  type PrPanelDraftState,
  type PrPanelDraftStore,
} from './pr-panel-drafts';
import type {
  PrDiscussionAddToChatPayload,
  PrDiscussionComment,
  PrDiscussionData,
  PrReactionContent,
  PrReviewThread,
} from './pr-discussion-types.js';
import { parseGitHubPrUrl } from './pr-link';
import styles from './PrDiscussionTimeline.module.css';

export interface PrDiscussionTimelineProps {
  prNumber: number;
  prUrl: string;
  /** Stable PR identity (workspace + repo + number); falls back to normalized prUrl. */
  identityKey?: string;
  draftKey?: string;
  draftStore?: PrPanelDraftStore | null;
  pendingReactionSubjects?: ReadonlySet<string>;
  now: number;
  discussion?: PrDiscussionData | null;
  discussionLoading?: boolean;
  discussionError?: string | null;
  onRetryDiscussion?: () => void;
  onLoadOlderComments?: () => void;
  loadingOlder?: boolean;
  fallbackBody?: string;
  fallbackAuthor?: string;
  fallbackComments?: readonly DaemonGitHubPrRecentComment[];
  initialFragment?: string;
  navigationSeq?: number;
  onAddToChat?: (payload: PrDiscussionAddToChatPayload) => void;
  canComment?: boolean;
  canSubmitComment?: boolean;
  onSubmitComment?: (body: string) => Promise<void>;
  canReplyToThreads?: boolean;
  onReplyToThread?: (threadId: string, body: string) => Promise<void>;
  canResolveThreads?: boolean;
  onSetThreadResolution?: (
    threadId: string,
    resolved: boolean,
  ) => Promise<void>;
  canReact?: boolean;
  onToggleReaction?: (
    subjectId: string,
    content: PrReactionContent,
    action: 'add' | 'remove',
  ) => Promise<void>;
  hidden?: boolean;
}

type DiscussionFilter = 'all' | 'unresolved' | 'comments';

const COLLAPSE_CHAR_THRESHOLD = 650;
const COLLAPSE_LINE_THRESHOLD = 10;

function isSafeHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function normalizeFragment(fragment: string | undefined): string | undefined {
  if (!fragment) return undefined;
  const trimmed = fragment.trim().replace(/^#/, '');
  return trimmed.length > 0 ? trimmed : undefined;
}

function matchesFragment(
  url: string | undefined,
  fragment: string | undefined,
): boolean {
  if (!url || !fragment) return false;
  const suffix = `#${fragment}`;
  if (url.endsWith(suffix)) return true;
  try {
    return new URL(url).hash === suffix;
  } catch {
    return false;
  }
}

function isCollapsibleBody(body: string): boolean {
  if (body.length > COLLAPSE_CHAR_THRESHOLD) return true;
  return body.split('\n').length > COLLAPSE_LINE_THRESHOLD;
}

function parseIsoSeconds(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

function reviewStateMeta(
  state: string | undefined,
): { labelKey: string; toneClass: string } | null {
  switch (state) {
    case 'APPROVED':
      return {
        labelKey: 'prDecision.reviewState.approved',
        toneClass: styles.pillSuccess,
      };
    case 'CHANGES_REQUESTED':
      return {
        labelKey: 'prDecision.reviewState.changesRequested',
        toneClass: styles.pillDanger,
      };
    case 'COMMENTED':
      return {
        labelKey: 'prDecision.reviewState.commented',
        toneClass: styles.pillNeutral,
      };
    case 'DISMISSED':
      return {
        labelKey: 'prDecision.reviewState.dismissed',
        toneClass: styles.pillNeutral,
      };
    case 'PENDING':
      return {
        labelKey: 'prDecision.reviewState.pending',
        toneClass: styles.pillWarning,
      };
    default:
      return null;
  }
}

export function PrDiscussionTimeline({
  prNumber,
  prUrl,
  identityKey,
  draftKey,
  draftStore,
  pendingReactionSubjects,
  now,
  discussion,
  discussionLoading = false,
  discussionError = null,
  onRetryDiscussion,
  onLoadOlderComments,
  loadingOlder = false,
  fallbackBody,
  fallbackAuthor,
  fallbackComments,
  initialFragment,
  navigationSeq,
  onAddToChat,
  canComment = false,
  canSubmitComment = true,
  onSubmitComment,
  canReplyToThreads = false,
  onReplyToThread,
  canResolveThreads = false,
  onSetThreadResolution,
  canReact = false,
  onToggleReaction,
  hidden = false,
}: PrDiscussionTimelineProps) {
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();

  const normalizedFragment = useMemo(
    () => normalizeFragment(initialFragment),
    [initialFragment],
  );

  const [filter, setFilter] = useState<DiscussionFilter>('all');
  const [expandedBodies, setExpandedBodies] = useState<Set<string>>(
    () => new Set(),
  );
  const [expandedThreads, setExpandedThreads] = useState<Set<string>>(
    () => new Set(),
  );
  const [expandedDiffs, setExpandedDiffs] = useState<Set<string>>(
    () => new Set(),
  );

  // Identity ignores URL casing normalisation so a decision response that
  // canonicalises owner/repo case never clears an in-progress draft.
  const prIdentityKey = useMemo(() => {
    if (identityKey) return identityKey;
    const parsed = parseGitHubPrUrl(prUrl);
    if (parsed) {
      return `${parsed.host}/${parsed.owner}/${parsed.repo}#${parsed.number}`.toLowerCase();
    }
    return `pr#${prNumber}:${prUrl.trim().toLowerCase()}`;
  }, [identityKey, prNumber, prUrl]);

  const [fallbackDraftStore] = useState<PrPanelDraftStore>(() =>
    createPrPanelDraftStore(),
  );
  const activeDraftStore = draftStore ?? fallbackDraftStore;
  const activeDraftKey = draftKey ?? prIdentityKey;
  const subscribeDraft = useCallback(
    (listener: () => void) =>
      activeDraftStore.subscribe(activeDraftKey, listener),
    [activeDraftKey, activeDraftStore],
  );
  const getDraftSnapshot = useCallback(
    () => activeDraftStore.get(activeDraftKey),
    [activeDraftKey, activeDraftStore],
  );
  const draftState = useSyncExternalStore(
    subscribeDraft,
    getDraftSnapshot,
    getDraftSnapshot,
  );
  const commentDraft = draftState.commentDraft;
  const replyDrafts = draftState.replyDrafts;
  const commentError = draftState.commentError;
  const replyErrors = draftState.replyErrors;
  const commentSubmitting = draftState.pendingComment !== undefined;
  const openReplyThreadSet = useMemo(
    () => new Set(draftState.openReplyThreads),
    [draftState.openReplyThreads],
  );
  const resolvingThreads = useMemo(
    () => new Set(draftState.pendingResolutionThreads ?? []),
    [draftState.pendingResolutionThreads],
  );
  const resolutionErrors = draftState.resolutionErrors;
  const reactionErrors = draftState.reactionErrors;

  const aliveRef = useRef(true);
  const highlightedElRef = useRef<HTMLElement | null>(null);
  const lastScrolledTargetRef = useRef<string | null>(null);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    setFilter('all');
    setExpandedBodies(new Set());
    setExpandedThreads(new Set());
    setExpandedDiffs(new Set());
    lastScrolledTargetRef.current = null;
  }, [prIdentityKey]);

  const effectiveAuthor = discussion?.author ?? fallbackAuthor ?? '';
  const effectiveBody = discussion ? discussion.body : (fallbackBody ?? '');
  const effectiveComments = useMemo<readonly PrDiscussionComment[]>(() => {
    if (discussion) return discussion.comments;
    if (!fallbackComments) return [];
    return fallbackComments.map((item) => ({
      id: item.id,
      kind: item.kind,
      author: item.author,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      state: item.state,
      body: item.bodyExcerpt,
      url: item.url,
    }));
  }, [discussion, fallbackComments]);

  const reviewThreads = useMemo<readonly PrReviewThread[]>(
    () => discussion?.reviewThreads ?? [],
    [discussion],
  );

  const unresolvedThreads = useMemo(
    () => reviewThreads.filter((thread) => !thread.isResolved),
    [reviewThreads],
  );

  const matchedFragmentKey = useMemo(() => {
    if (!normalizedFragment) return null;
    for (const comment of effectiveComments) {
      if (matchesFragment(comment.url, normalizedFragment)) {
        return `comment:${comment.id}`;
      }
    }
    for (const thread of reviewThreads) {
      for (const comment of thread.comments) {
        if (matchesFragment(comment.url, normalizedFragment)) {
          return `thread-comment:${thread.id}:${comment.id}`;
        }
      }
    }
    return null;
  }, [effectiveComments, reviewThreads, normalizedFragment]);

  const fragmentMatchedThreadIds = useMemo(() => {
    const ids = new Set<string>();
    if (!normalizedFragment) return ids;
    for (const thread of reviewThreads) {
      if (
        thread.comments.some((c) => matchesFragment(c.url, normalizedFragment))
      ) {
        ids.add(thread.id);
      }
    }
    return ids;
  }, [reviewThreads, normalizedFragment]);

  useEffect(() => {
    if (normalizedFragment) {
      setFilter('all');
    }
    lastScrolledTargetRef.current = null;
  }, [normalizedFragment, navigationSeq]);

  useEffect(() => {
    if (hidden || !matchedFragmentKey || filter !== 'all') return;
    const scrollSignature = `${prNumber}:${navigationSeq ?? ''}:${normalizedFragment}:${matchedFragmentKey}`;
    if (lastScrolledTargetRef.current === scrollSignature) return;
    const el = highlightedElRef.current;
    if (!el) return;
    lastScrolledTargetRef.current = scrollSignature;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }, [
    hidden,
    prNumber,
    navigationSeq,
    normalizedFragment,
    matchedFragmentKey,
    filter,
  ]);

  const setHighlightedEl = useCallback((node: HTMLElement | null) => {
    highlightedElRef.current = node;
  }, []);

  const toggleInSet = useCallback(
    (
      setter: React.Dispatch<React.SetStateAction<Set<string>>>,
      key: string,
    ) => {
      setter((prev) => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
        }
        return next;
      });
    },
    [],
  );

  const toggleReplyThread = useCallback(
    (threadId: string) => {
      activeDraftStore.update(activeDraftKey, (current) => {
        const next = new Set(current.openReplyThreads);
        if (next.has(threadId)) {
          next.delete(threadId);
        } else {
          next.add(threadId);
        }
        return { ...current, openReplyThreads: Array.from(next) };
      });
    },
    [activeDraftKey, activeDraftStore],
  );

  const handleSubmitComment = useCallback(async () => {
    if (!canSubmitComment || !onSubmitComment) return;
    const current = activeDraftStore.get(activeDraftKey);
    if (current.pendingComment !== undefined) return;
    const trimmed = current.commentDraft.trim();
    if (!trimmed) return;
    activeDraftStore.update(activeDraftKey, (state) => {
      const next: PrPanelDraftState = {
        ...state,
        pendingComment: trimmed,
      };
      delete next.commentError;
      return next;
    });
    try {
      await onSubmitComment(trimmed);
      activeDraftStore.update(activeDraftKey, (state) => {
        const next: PrPanelDraftState = { ...state };
        if (state.commentDraft.trim() === trimmed) {
          next.commentDraft = '';
        }
        delete next.pendingComment;
        delete next.commentError;
        return next;
      });
    } catch (err) {
      const message =
        extractPrActionErrorMessage(err) ||
        t('prPanel.discussion.composer.failed');
      activeDraftStore.update(activeDraftKey, (state) => {
        const next: PrPanelDraftState = {
          ...state,
          commentError: message,
        };
        delete next.pendingComment;
        return next;
      });
    }
  }, [activeDraftKey, activeDraftStore, canSubmitComment, onSubmitComment, t]);

  const handleComposerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.nativeEvent.isComposing) return;
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        if (canSubmitComment) void handleSubmitComment();
      }
    },
    [canSubmitComment, handleSubmitComment],
  );

  const handleSubmitThreadReply = useCallback(
    async (threadId: string) => {
      if (!onReplyToThread) return;
      const current = activeDraftStore.get(activeDraftKey);
      if (current.pendingReplies?.[threadId] !== undefined) return;
      const trimmed = (current.replyDrafts[threadId] ?? '').trim();
      if (!trimmed) return;
      activeDraftStore.update(activeDraftKey, (state) => {
        const next: PrPanelDraftState = {
          ...state,
          pendingReplies: {
            ...(state.pendingReplies ?? {}),
            [threadId]: trimmed,
          },
        };
        if (state.replyErrors && threadId in state.replyErrors) {
          const nextReplyErrors = { ...state.replyErrors };
          delete nextReplyErrors[threadId];
          next.replyErrors = nextReplyErrors;
        }
        return next;
      });
      try {
        await onReplyToThread(threadId, trimmed);
        activeDraftStore.update(activeDraftKey, (state) => {
          const nextReplyDrafts = { ...state.replyDrafts };
          if ((nextReplyDrafts[threadId] ?? '').trim() === trimmed) {
            delete nextReplyDrafts[threadId];
          }
          const nextOpenReplyThreads = state.openReplyThreads.filter(
            (id) => id !== threadId,
          );
          const nextPendingReplies = { ...(state.pendingReplies ?? {}) };
          delete nextPendingReplies[threadId];
          const next: PrPanelDraftState = {
            ...state,
            replyDrafts: nextReplyDrafts,
            openReplyThreads: nextOpenReplyThreads,
            pendingReplies: nextPendingReplies,
          };
          if (state.replyErrors && threadId in state.replyErrors) {
            const nextReplyErrors = { ...state.replyErrors };
            delete nextReplyErrors[threadId];
            next.replyErrors = nextReplyErrors;
          }
          return next;
        });
      } catch (err) {
        const message =
          extractPrActionErrorMessage(err) ||
          t('prPanel.discussion.thread.replyFailed');
        activeDraftStore.update(activeDraftKey, (state) => {
          const nextPendingReplies = { ...(state.pendingReplies ?? {}) };
          delete nextPendingReplies[threadId];
          return {
            ...state,
            pendingReplies: nextPendingReplies,
            replyErrors: { ...(state.replyErrors ?? {}), [threadId]: message },
          };
        });
      }
    },
    [activeDraftKey, activeDraftStore, onReplyToThread, t],
  );

  const handleSetThreadResolution = useCallback(
    async (threadId: string, resolved: boolean) => {
      if (!onSetThreadResolution) return;
      const current = activeDraftStore.get(activeDraftKey);
      if ((current.pendingResolutionThreads ?? []).includes(threadId)) return;
      activeDraftStore.update(activeDraftKey, (state) => {
        const next: PrPanelDraftState = {
          ...state,
          pendingResolutionThreads: [
            ...(state.pendingResolutionThreads ?? []),
            threadId,
          ],
        };
        if (state.resolutionErrors && threadId in state.resolutionErrors) {
          const nextResolutionErrors = { ...state.resolutionErrors };
          delete nextResolutionErrors[threadId];
          next.resolutionErrors = nextResolutionErrors;
        }
        return next;
      });
      try {
        await onSetThreadResolution(threadId, resolved);
        activeDraftStore.update(activeDraftKey, (state) => {
          const next: PrPanelDraftState = {
            ...state,
            pendingResolutionThreads: (
              state.pendingResolutionThreads ?? []
            ).filter((id) => id !== threadId),
          };
          if (state.resolutionErrors && threadId in state.resolutionErrors) {
            const nextResolutionErrors = { ...state.resolutionErrors };
            delete nextResolutionErrors[threadId];
            next.resolutionErrors = nextResolutionErrors;
          }
          return next;
        });
      } catch (err) {
        const message =
          extractPrActionErrorMessage(err) ||
          t('prPanel.discussion.thread.resolutionFailed');
        activeDraftStore.update(activeDraftKey, (state) => ({
          ...state,
          pendingResolutionThreads: (
            state.pendingResolutionThreads ?? []
          ).filter((id) => id !== threadId),
          resolutionErrors: {
            ...(state.resolutionErrors ?? {}),
            [threadId]: message,
          },
        }));
      }
    },
    [activeDraftKey, activeDraftStore, onSetThreadResolution, t],
  );

  const usingFallback =
    !discussion &&
    !discussionLoading &&
    (Boolean(fallbackBody) || (fallbackComments?.length ?? 0) > 0);

  // Reaction mutations reconcile against the full discussion payload; while
  // only fallback excerpts are available the reaction bars stay read-only.
  const reactionActionsEnabled = canReact && Boolean(discussion);

  const showFilterBar =
    effectiveComments.length > 0 || reviewThreads.length > 0;
  const visibleThreads =
    filter === 'unresolved'
      ? unresolvedThreads
      : filter === 'all'
        ? reviewThreads
        : [];
  const showOpeningAndBody = filter === 'all' || filter === 'comments';
  const showComments = filter === 'all' || filter === 'comments';

  const bodyCollapsible = isCollapsibleBody(effectiveBody);
  const bodyExpanded = expandedBodies.has('pr-body');
  const openedSec = parseIsoSeconds(discussion?.createdAt);
  const hasAnyContent =
    Boolean(effectiveAuthor) ||
    Boolean(effectiveBody) ||
    effectiveComments.length > 0 ||
    reviewThreads.length > 0;

  return (
    <section
      className={styles.timeline}
      data-testid="pr-discussion-timeline"
      aria-label={t('prPanel.discussion.heading')}
      hidden={hidden}
    >
      <div className={styles.sectionHeader}>
        <h4 className={styles.sectionHeading}>
          {t('prPanel.discussion.heading')}
        </h4>
        {showFilterBar && (
          <div
            className={styles.filterBar}
            role="group"
            aria-label={t('prPanel.discussion.filterAria')}
            data-testid="pr-discussion-filters"
          >
            <button
              type="button"
              className={`${styles.filterPill} ${
                filter === 'all' ? styles.filterPillActive : ''
              }`}
              aria-pressed={filter === 'all'}
              data-testid="pr-discussion-filter-all"
              onClick={() => setFilter('all')}
            >
              {t('prPanel.discussion.filter.all')}
            </button>
            {reviewThreads.length > 0 && (
              <button
                type="button"
                className={`${styles.filterPill} ${
                  filter === 'unresolved'
                    ? styles.filterPillActive
                    : unresolvedThreads.length > 0
                      ? styles.filterPillAttention
                      : ''
                }`}
                aria-pressed={filter === 'unresolved'}
                data-testid="pr-discussion-filter-unresolved"
                onClick={() => setFilter('unresolved')}
              >
                {t('prPanel.discussion.filter.unresolved', {
                  count: unresolvedThreads.length,
                })}
              </button>
            )}
            <button
              type="button"
              className={`${styles.filterPill} ${
                filter === 'comments' ? styles.filterPillActive : ''
              }`}
              aria-pressed={filter === 'comments'}
              data-testid="pr-discussion-filter-comments"
              onClick={() => setFilter('comments')}
            >
              {t('prPanel.discussion.filter.comments')}
            </button>
          </div>
        )}
      </div>

      {discussionLoading && !discussion && (
        <div
          className={styles.statusBanner}
          role="status"
          data-testid="pr-discussion-loading"
        >
          <span>{t('prPanel.discussion.loading')}</span>
        </div>
      )}

      {discussionError && (
        <div
          className={`${styles.statusBanner} ${styles.errorBanner}`}
          role="alert"
          data-testid="pr-discussion-error"
        >
          <span className={styles.errorBannerContent}>
            <AlertCircleIcon size={14} aria-hidden="true" />
            <span>
              {t('prPanel.discussion.error')} {discussionError}
            </span>
          </span>
          {onRetryDiscussion && (
            <button
              type="button"
              className={styles.retryBtn}
              data-testid="pr-discussion-retry"
              onClick={onRetryDiscussion}
            >
              <RefreshCwIcon size={13} aria-hidden="true" />
              <span>{t('prPanel.discussion.retry')}</span>
            </button>
          )}
        </div>
      )}

      {usingFallback && (
        <p
          className={styles.noticeText}
          data-testid="pr-discussion-fallback-notice"
        >
          {t('prPanel.discussion.fallbackNotice')}
        </p>
      )}

      {!hasAnyContent && !discussionLoading && !discussionError && (
        <p className={styles.noticeText} data-testid="pr-discussion-empty">
          {t('prPanel.discussion.empty')}
        </p>
      )}

      {showOpeningAndBody && (effectiveAuthor || effectiveBody) && (
        <>
          {effectiveAuthor && (
            <div
              className={styles.eventLine}
              data-testid="pr-discussion-opened-event"
            >
              <span>
                {t('prPanel.discussion.openedBy', { author: effectiveAuthor })}
              </span>
              {openedSec !== null && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className={styles.timestamp}>
                    {timeAgo(openedSec, now, language)}
                  </span>
                </>
              )}
            </div>
          )}

          {effectiveBody.trim().length > 0 ? (
            <article className={styles.card} data-testid="pr-discussion-body">
              <div
                className={`${styles.bodyWrap} ${
                  bodyCollapsible && !bodyExpanded ? styles.bodyClamped : ''
                }`}
                data-clamped={
                  bodyCollapsible && !bodyExpanded ? 'true' : undefined
                }
              >
                <Markdown content={effectiveBody} />
              </div>
              {discussion?.bodyTruncated && (
                <p className={styles.noticeText}>
                  {t('prPanel.discussion.truncatedBody')}
                </p>
              )}
              <PrReactionBar
                subjectId={discussion?.id}
                reactionGroups={discussion?.reactionGroups}
                canReact={reactionActionsEnabled}
                busy={
                  discussion?.id
                    ? pendingReactionSubjects?.has(discussion.id)
                    : false
                }
                errorMessage={
                  discussion?.id ? reactionErrors?.[discussion.id] : undefined
                }
                onToggleReaction={onToggleReaction}
              />
              {(onAddToChat || bodyCollapsible || isSafeHttpUrl(prUrl)) && (
                <div className={styles.cardFooter}>
                  {onAddToChat && (
                    <button
                      type="button"
                      className={styles.footerBtn}
                      aria-label={t('prPanel.actions.addBodyToChatAria')}
                      data-testid="pr-discussion-body-add-to-chat"
                      onClick={() =>
                        onAddToChat({
                          author: effectiveAuthor || 'unknown',
                          kind: 'pr_body',
                          commentUrl: isSafeHttpUrl(prUrl) ? prUrl : undefined,
                          body: effectiveBody,
                        })
                      }
                    >
                      <MessageSquarePlusIcon size={13} aria-hidden="true" />
                      <span>{t('prPanel.actions.addToChat')}</span>
                    </button>
                  )}
                  {bodyCollapsible && (
                    <button
                      type="button"
                      className={styles.footerBtn}
                      aria-expanded={bodyExpanded}
                      data-testid="pr-discussion-body-expand"
                      onClick={() => toggleInSet(setExpandedBodies, 'pr-body')}
                    >
                      <span>
                        {t(
                          bodyExpanded
                            ? 'prPanel.discussion.collapse'
                            : 'prPanel.discussion.expand',
                        )}
                      </span>
                    </button>
                  )}
                  {isSafeHttpUrl(prUrl) && (
                    <a
                      href={prUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.footerLink}
                      aria-label={t('githubPrDetail.openOnGitHub')}
                      onClick={(event) => openExternalLink(event, prUrl)}
                    >
                      <ExternalLinkIcon size={13} aria-hidden="true" />
                    </a>
                  )}
                </div>
              )}
            </article>
          ) : (
            <>
              <p className={styles.noticeText}>
                {t('prPanel.discussion.noDescription')}
              </p>
              <PrReactionBar
                subjectId={discussion?.id}
                reactionGroups={discussion?.reactionGroups}
                canReact={reactionActionsEnabled}
                busy={
                  discussion?.id
                    ? pendingReactionSubjects?.has(discussion.id)
                    : false
                }
                errorMessage={
                  discussion?.id ? reactionErrors?.[discussion.id] : undefined
                }
                onToggleReaction={onToggleReaction}
              />
            </>
          )}
        </>
      )}

      {showComments && discussion?.commentsHasMore && onLoadOlderComments && (
        <button
          type="button"
          className={styles.loadOlderBtn}
          disabled={loadingOlder}
          aria-busy={loadingOlder || undefined}
          data-testid="pr-discussion-load-older"
          onClick={onLoadOlderComments}
        >
          <span>
            {t(
              loadingOlder
                ? 'prPanel.discussion.loadingOlder'
                : 'prPanel.discussion.loadOlder',
            )}
          </span>
        </button>
      )}

      {showComments &&
        effectiveComments.map((comment) => {
          const itemKey = `comment:${comment.id}`;
          const isTarget = matchedFragmentKey === itemKey;
          const hasBody = comment.body.trim().length > 0;
          const collapsible = hasBody && isCollapsibleBody(comment.body);
          const isExpanded = expandedBodies.has(itemKey) || isTarget;
          const isMinimizedCollapsed =
            comment.isMinimized === true && !isExpanded;
          const clamped = !isMinimizedCollapsed && collapsible && !isExpanded;
          const tsSec = parseIsoSeconds(comment.updatedAt ?? comment.createdAt);
          const stateBadge = reviewStateMeta(comment.state);
          const safeUrl = isSafeHttpUrl(comment.url) ? comment.url : undefined;

          return (
            <article
              key={comment.id}
              ref={isTarget ? setHighlightedEl : undefined}
              className={`${styles.card} ${isTarget ? styles.highlighted : ''}`}
              data-testid={`pr-discussion-comment-${comment.id}`}
              data-highlighted={isTarget ? 'true' : undefined}
            >
              <div className={styles.cardHeader}>
                <div className={styles.metaCluster}>
                  <span className={styles.author}>@{comment.author}</span>
                  {stateBadge && (
                    <span className={`${styles.pill} ${stateBadge.toneClass}`}>
                      {t(stateBadge.labelKey)}
                    </span>
                  )}
                  {comment.commitOid && (
                    <code className={styles.monoBadge}>
                      {comment.commitOid.slice(0, 7)}
                    </code>
                  )}
                  {comment.isMinimized && (
                    <span className={`${styles.pill} ${styles.pillNeutral}`}>
                      {t('prPanel.discussion.minimized')}
                    </span>
                  )}
                </div>
                {tsSec !== null && (
                  <span className={styles.timestamp}>
                    {timeAgo(tsSec, now, language)}
                  </span>
                )}
              </div>

              {!isMinimizedCollapsed && hasBody && (
                <div
                  className={`${styles.bodyWrap} ${
                    clamped ? styles.bodyClamped : ''
                  }`}
                  data-clamped={clamped ? 'true' : undefined}
                >
                  <Markdown content={comment.body} />
                </div>
              )}

              {!isMinimizedCollapsed && comment.bodyTruncated && (
                <p className={styles.noticeText}>
                  {t('prPanel.discussion.truncatedBody')}
                </p>
              )}

              {!isMinimizedCollapsed && (
                <PrReactionBar
                  subjectId={comment.id}
                  reactionGroups={comment.reactionGroups}
                  canReact={reactionActionsEnabled}
                  busy={pendingReactionSubjects?.has(comment.id) ?? false}
                  errorMessage={reactionErrors?.[comment.id]}
                  onToggleReaction={onToggleReaction}
                />
              )}

              {((onAddToChat && hasBody && !isMinimizedCollapsed) ||
                collapsible ||
                comment.isMinimized ||
                safeUrl) && (
                <div className={styles.cardFooter}>
                  {onAddToChat && hasBody && !isMinimizedCollapsed && (
                    <button
                      type="button"
                      className={styles.footerBtn}
                      aria-label={t('prPanel.actions.addCommentToChatAria', {
                        author: comment.author,
                      })}
                      data-testid={`pr-discussion-add-to-chat-${comment.id}`}
                      onClick={() =>
                        onAddToChat({
                          author: comment.author,
                          kind: comment.kind,
                          state: comment.state,
                          commentUrl: safeUrl,
                          body: comment.body,
                        })
                      }
                    >
                      <MessageSquarePlusIcon size={13} aria-hidden="true" />
                      <span>{t('prPanel.actions.addToChat')}</span>
                    </button>
                  )}
                  {(collapsible || comment.isMinimized) && !isTarget && (
                    <button
                      type="button"
                      className={styles.footerBtn}
                      aria-expanded={isExpanded}
                      data-testid={`pr-discussion-expand-${comment.id}`}
                      onClick={() => toggleInSet(setExpandedBodies, itemKey)}
                    >
                      <span>
                        {t(
                          isExpanded
                            ? 'prPanel.discussion.collapse'
                            : 'prPanel.discussion.expand',
                        )}
                      </span>
                    </button>
                  )}
                  {safeUrl && (
                    <a
                      href={safeUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.footerLink}
                      aria-label={t('prPanel.discussion.openCommentAria')}
                      data-testid={`pr-discussion-external-${comment.id}`}
                      onClick={(event) => openExternalLink(event, safeUrl)}
                    >
                      <ExternalLinkIcon size={13} aria-hidden="true" />
                    </a>
                  )}
                </div>
              )}
            </article>
          );
        })}

      {showComments && discussion?.reviewsTruncated && (
        <p className={styles.noticeText}>
          {t('prPanel.discussion.reviewsTruncated')}
        </p>
      )}

      {visibleThreads.map((thread) => {
        const lineNum = thread.line ?? thread.originalLine;
        const locationLabel = thread.path
          ? lineNum !== undefined
            ? `${thread.path}:${lineNum}`
            : thread.path
          : t('prPanel.discussion.thread.generalFile');
        const hasFragmentMatch = fragmentMatchedThreadIds.has(thread.id);
        const isThreadOpen =
          !thread.isResolved ||
          expandedThreads.has(thread.id) ||
          hasFragmentMatch;
        const diffHunk = thread.comments.find((c) => c.diffHunk)?.diffHunk;
        const isReplySubmitting =
          draftState.pendingReplies?.[thread.id] !== undefined;
        const diffOpen = expandedDiffs.has(thread.id);

        return (
          <div
            key={thread.id}
            className={`${styles.threadCard} ${
              thread.isResolved ? styles.threadCardResolved : ''
            }`}
            data-testid={`pr-review-thread-${thread.id}`}
            data-resolved={thread.isResolved ? 'true' : 'false'}
          >
            <div className={styles.threadHeader}>
              <div className={styles.metaCluster}>
                <code className={styles.monoBadge}>{locationLabel}</code>
                <span
                  className={`${styles.pill} ${
                    thread.isResolved ? styles.pillNeutral : styles.pillWarning
                  }`}
                >
                  {t(
                    thread.isResolved
                      ? 'prPanel.discussion.thread.resolved'
                      : 'prPanel.discussion.thread.unresolved',
                  )}
                </span>
                {thread.isOutdated && (
                  <span className={`${styles.pill} ${styles.pillNeutral}`}>
                    {t('prPanel.discussion.thread.outdated')}
                  </span>
                )}
              </div>

              <div className={styles.metaCluster}>
                {canResolveThreads &&
                  onSetThreadResolution &&
                  (!thread.isResolved
                    ? thread.viewerCanResolve !== false
                    : thread.viewerCanUnresolve !== false) && (
                    <button
                      type="button"
                      className={styles.footerBtn}
                      disabled={resolvingThreads.has(thread.id)}
                      aria-busy={resolvingThreads.has(thread.id) || undefined}
                      data-testid={
                        thread.isResolved
                          ? `pr-review-thread-unresolve-${thread.id}`
                          : `pr-review-thread-resolve-${thread.id}`
                      }
                      onClick={() =>
                        void handleSetThreadResolution(
                          thread.id,
                          !thread.isResolved,
                        )
                      }
                    >
                      {thread.isResolved ? (
                        <RotateCcwIcon size={13} aria-hidden="true" />
                      ) : (
                        <CheckCircle2Icon size={13} aria-hidden="true" />
                      )}
                      <span>
                        {t(
                          resolvingThreads.has(thread.id)
                            ? thread.isResolved
                              ? 'prPanel.discussion.thread.unresolving'
                              : 'prPanel.discussion.thread.resolving'
                            : thread.isResolved
                              ? 'prPanel.discussion.thread.unresolve'
                              : 'prPanel.discussion.thread.resolve',
                        )}
                      </span>
                    </button>
                  )}
                {isThreadOpen && diffHunk && (
                  <button
                    type="button"
                    className={styles.footerBtn}
                    aria-expanded={diffOpen}
                    data-testid={`pr-review-thread-diff-toggle-${thread.id}`}
                    onClick={() => toggleInSet(setExpandedDiffs, thread.id)}
                  >
                    <FileDiffIcon size={13} aria-hidden="true" />
                    <span>
                      {t(
                        diffOpen
                          ? 'prPanel.discussion.thread.hideDiff'
                          : 'prPanel.discussion.thread.showDiff',
                      )}
                    </span>
                  </button>
                )}
                {thread.isResolved && !hasFragmentMatch && (
                  <button
                    type="button"
                    className={styles.footerBtn}
                    aria-expanded={isThreadOpen}
                    data-testid={`pr-review-thread-toggle-${thread.id}`}
                    onClick={() => toggleInSet(setExpandedThreads, thread.id)}
                  >
                    {isThreadOpen ? (
                      <ChevronDownIcon size={13} aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon size={13} aria-hidden="true" />
                    )}
                    <span>
                      {isThreadOpen
                        ? t('prPanel.discussion.thread.hideThread')
                        : t('prPanel.discussion.thread.showThread', {
                            count: thread.comments.length,
                          })}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {resolutionErrors?.[thread.id] && (
              <div
                className={`${styles.statusBanner} ${styles.errorBanner}`}
                role="alert"
                data-testid={`pr-review-thread-error-${thread.id}`}
              >
                <span className={styles.errorBannerContent}>
                  <AlertCircleIcon size={14} aria-hidden="true" />
                  <span>{resolutionErrors[thread.id]}</span>
                </span>
              </div>
            )}

            {isThreadOpen && (
              <>
                {diffOpen && diffHunk && (
                  <pre
                    className={styles.diffHunk}
                    data-testid={`pr-review-thread-diff-${thread.id}`}
                  >
                    {diffHunk}
                  </pre>
                )}
                <div className={styles.threadComments}>
                  {thread.comments.map((comment) => {
                    const itemKey = `thread-comment:${thread.id}:${comment.id}`;
                    const isTarget = matchedFragmentKey === itemKey;
                    const collapsible = isCollapsibleBody(comment.body);
                    const isExpanded = expandedBodies.has(itemKey) || isTarget;
                    const clamped = collapsible && !isExpanded;
                    const tsSec = parseIsoSeconds(
                      comment.updatedAt ?? comment.createdAt,
                    );
                    const safeUrl = isSafeHttpUrl(comment.url)
                      ? comment.url
                      : undefined;

                    return (
                      <article
                        key={comment.id}
                        ref={isTarget ? setHighlightedEl : undefined}
                        className={`${styles.threadCommentItem} ${
                          isTarget ? styles.highlighted : ''
                        }`}
                        data-testid={`pr-review-thread-comment-${comment.id}`}
                        data-highlighted={isTarget ? 'true' : undefined}
                      >
                        <div className={styles.cardHeader}>
                          <span className={styles.author}>
                            @{comment.author}
                          </span>
                          {tsSec !== null && (
                            <span className={styles.timestamp}>
                              {timeAgo(tsSec, now, language)}
                            </span>
                          )}
                        </div>
                        <div
                          className={`${styles.bodyWrap} ${
                            clamped ? styles.bodyClamped : ''
                          }`}
                          data-clamped={clamped ? 'true' : undefined}
                        >
                          <Markdown content={comment.body} />
                        </div>
                        {comment.bodyTruncated && (
                          <p className={styles.noticeText}>
                            {t('prPanel.discussion.truncatedBody')}
                          </p>
                        )}
                        <PrReactionBar
                          subjectId={comment.id}
                          reactionGroups={comment.reactionGroups}
                          canReact={reactionActionsEnabled}
                          busy={
                            pendingReactionSubjects?.has(comment.id) ?? false
                          }
                          errorMessage={reactionErrors?.[comment.id]}
                          onToggleReaction={onToggleReaction}
                        />
                        {(onAddToChat || collapsible || safeUrl) && (
                          <div className={styles.cardFooter}>
                            {onAddToChat && (
                              <button
                                type="button"
                                className={styles.footerBtn}
                                aria-label={t(
                                  'prPanel.actions.addThreadToChatAria',
                                  { path: locationLabel },
                                )}
                                data-testid={`pr-review-thread-add-to-chat-${comment.id}`}
                                onClick={() =>
                                  onAddToChat({
                                    author: comment.author,
                                    kind: 'review_thread',
                                    path: thread.path,
                                    line: lineNum,
                                    commentUrl: safeUrl,
                                    body: comment.body,
                                  })
                                }
                              >
                                <MessageSquarePlusIcon
                                  size={13}
                                  aria-hidden="true"
                                />
                                <span>{t('prPanel.actions.addToChat')}</span>
                              </button>
                            )}
                            {collapsible && !isTarget && (
                              <button
                                type="button"
                                className={styles.footerBtn}
                                aria-expanded={isExpanded}
                                data-testid={`pr-review-thread-expand-${comment.id}`}
                                onClick={() =>
                                  toggleInSet(setExpandedBodies, itemKey)
                                }
                              >
                                <span>
                                  {t(
                                    isExpanded
                                      ? 'prPanel.discussion.collapse'
                                      : 'prPanel.discussion.expand',
                                  )}
                                </span>
                              </button>
                            )}
                            {safeUrl && (
                              <a
                                href={safeUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={styles.footerLink}
                                aria-label={t(
                                  'prPanel.discussion.openCommentAria',
                                )}
                                onClick={(event) =>
                                  openExternalLink(event, safeUrl)
                                }
                              >
                                <ExternalLinkIcon
                                  size={13}
                                  aria-hidden="true"
                                />
                              </a>
                            )}
                          </div>
                        )}
                      </article>
                    );
                  })}
                  {thread.commentsTruncated && (
                    <p className={styles.noticeText}>
                      {t('prPanel.discussion.thread.commentsTruncated')}
                    </p>
                  )}
                </div>
                {canReplyToThreads &&
                  onReplyToThread &&
                  thread.viewerCanReply !== false &&
                  (openReplyThreadSet.has(thread.id) ? (
                    <form
                      className={styles.threadReplyForm}
                      data-testid={`pr-review-thread-reply-form-${thread.id}`}
                      onSubmit={(event) => {
                        event.preventDefault();
                        void handleSubmitThreadReply(thread.id);
                      }}
                    >
                      <textarea
                        className={styles.threadReplyTextarea}
                        value={replyDrafts[thread.id] ?? ''}
                        onChange={(event) => {
                          const value = event.target.value;
                          activeDraftStore.update(activeDraftKey, (state) => {
                            const next: PrPanelDraftState = {
                              ...state,
                              replyDrafts: {
                                ...state.replyDrafts,
                                [thread.id]: value,
                              },
                            };
                            if (
                              state.replyErrors &&
                              thread.id in state.replyErrors
                            ) {
                              const nextReplyErrors = { ...state.replyErrors };
                              delete nextReplyErrors[thread.id];
                              next.replyErrors = nextReplyErrors;
                            }
                            return next;
                          });
                        }}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing) return;
                          if (
                            (event.metaKey || event.ctrlKey) &&
                            event.key === 'Enter'
                          ) {
                            event.preventDefault();
                            void handleSubmitThreadReply(thread.id);
                          }
                        }}
                        placeholder={t(
                          'prPanel.discussion.thread.replyPlaceholder',
                        )}
                        aria-label={t('prPanel.discussion.thread.replyAria', {
                          path: locationLabel,
                        })}
                        disabled={isReplySubmitting}
                        data-testid={`pr-review-thread-reply-input-${thread.id}`}
                      />
                      {replyErrors?.[thread.id] && (
                        <div
                          className={`${styles.statusBanner} ${styles.errorBanner}`}
                          role="alert"
                          data-testid={`pr-review-thread-reply-error-${thread.id}`}
                        >
                          <span className={styles.errorBannerContent}>
                            <AlertCircleIcon size={14} aria-hidden="true" />
                            <span>{replyErrors[thread.id]}</span>
                          </span>
                        </div>
                      )}
                      <div className={styles.composerFooter}>
                        <span className={styles.composerHint}>
                          {t('prPanel.discussion.composer.hint')}
                        </span>
                        <div className={styles.metaCluster}>
                          <button
                            type="button"
                            className={styles.footerBtn}
                            disabled={isReplySubmitting}
                            data-testid={`pr-review-thread-reply-cancel-${thread.id}`}
                            onClick={() => toggleReplyThread(thread.id)}
                          >
                            <span>
                              {t('prPanel.discussion.thread.replyCancel')}
                            </span>
                          </button>
                          <button
                            type="submit"
                            className={styles.submitBtn}
                            disabled={
                              isReplySubmitting ||
                              !(replyDrafts[thread.id] ?? '').trim()
                            }
                            aria-busy={isReplySubmitting || undefined}
                            data-testid={`pr-review-thread-reply-submit-${thread.id}`}
                          >
                            <SendIcon size={13} aria-hidden="true" />
                            <span>
                              {t(
                                isReplySubmitting
                                  ? 'prPanel.discussion.thread.replySubmitting'
                                  : 'prPanel.discussion.thread.replySubmit',
                              )}
                            </span>
                          </button>
                        </div>
                      </div>
                    </form>
                  ) : (
                    <div className={styles.threadReplyTriggerRow}>
                      <button
                        type="button"
                        className={styles.footerBtn}
                        data-testid={`pr-review-thread-reply-open-${thread.id}`}
                        onClick={() => toggleReplyThread(thread.id)}
                      >
                        <ReplyIcon size={13} aria-hidden="true" />
                        <span>{t('prPanel.discussion.thread.reply')}</span>
                      </button>
                    </div>
                  ))}
              </>
            )}
          </div>
        );
      })}

      {filter === 'unresolved' && unresolvedThreads.length === 0 && (
        <p
          className={styles.noticeText}
          data-testid="pr-discussion-filter-empty"
        >
          {t('prPanel.discussion.filterEmpty')}
        </p>
      )}

      {(filter === 'all' || filter === 'unresolved') &&
        discussion?.reviewThreadsTruncated && (
          <p className={styles.noticeText}>
            {t('prPanel.discussion.threadsTruncated')}
          </p>
        )}

      {canComment && onSubmitComment && (
        <form
          className={styles.composer}
          data-testid="pr-discussion-composer"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmitComment();
          }}
        >
          <textarea
            className={styles.composerTextarea}
            value={commentDraft}
            onChange={(event) => {
              const value = event.target.value;
              activeDraftStore.update(activeDraftKey, (state) => {
                const next: PrPanelDraftState = {
                  ...state,
                  commentDraft: value,
                };
                delete next.commentError;
                return next;
              });
            }}
            onKeyDown={handleComposerKeyDown}
            placeholder={t('prPanel.discussion.composer.placeholder')}
            aria-label={t('prPanel.discussion.composer.ariaLabel')}
            disabled={commentSubmitting}
            data-testid="pr-discussion-composer-input"
          />
          {commentError && (
            <div
              className={`${styles.statusBanner} ${styles.errorBanner}`}
              role="alert"
              data-testid="pr-discussion-composer-error"
            >
              <span className={styles.errorBannerContent}>
                <AlertCircleIcon size={14} aria-hidden="true" />
                <span>{commentError}</span>
              </span>
            </div>
          )}
          <div className={styles.composerFooter}>
            <span className={styles.composerHint}>
              {t('prPanel.discussion.composer.hint')}
            </span>
            <button
              type="submit"
              className={styles.submitBtn}
              disabled={
                commentSubmitting || !canSubmitComment || !commentDraft.trim()
              }
              aria-busy={commentSubmitting || undefined}
              data-testid="pr-discussion-composer-submit"
            >
              <SendIcon size={13} aria-hidden="true" />
              <span>
                {t(
                  commentSubmitting
                    ? 'prPanel.discussion.composer.submitting'
                    : 'prPanel.discussion.composer.submit',
                )}
              </span>
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
