/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { PaperclipIcon, SearchIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { Textarea } from '../ui/textarea';
import {
  getResolvedFailSeqSet,
  getSwarmMemberColor,
  summarizeOneLine,
} from './swarm-helpers';
import type {
  SwarmBoardMessage,
  SwarmBoardMessageType,
  SwarmMemberRecord,
} from './swarm-types';
import styles from './SwarmPanel.module.css';

const LONG_POST_CHAR_LIMIT = 320;
const LONG_POST_LINE_LIMIT = 6;

type TypedBoardMessageType = Exclude<SwarmBoardMessageType, 'post'>;

function isTypedMessageType(
  value: SwarmBoardMessageType | undefined,
): value is TypedBoardMessageType {
  return value === 'fact' || value === 'fail' || value === 'patch_summary';
}

function getAttachmentLabel(attachmentPath: string): string {
  const parts = attachmentPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? attachmentPath;
}

export interface SwarmBoardTabProps {
  composerDraft: string;
  setComposerDraft: (text: string) => void;
  composerTarget: string;
  setComposerTarget: (target: string) => void;
  composerSending: boolean;
  setComposerSending: (sending: boolean) => void;
  posts: readonly SwarmBoardMessage[];
  members: readonly SwarmMemberRecord[];
  head: number;
  lastSeenHead: number;
  onMarkCaughtUp: (seq: number) => void;
  fromFilter: string;
  onFromFilterChange: (value: string) => void;
  jumpTargetSeq: number | null;
  onJumpHandled: () => void;
  onPostBoardMessage?: (text: string) => Promise<void>;
  onSendDirectMessage?: (memberName: string, text: string) => Promise<void>;
}

function previewPost(text: string): { long: boolean; preview: string } {
  const lines = text.split(/\r?\n/);
  const long =
    text.length > LONG_POST_CHAR_LIMIT || lines.length > LONG_POST_LINE_LIMIT;
  const clipped = lines
    .slice(0, LONG_POST_LINE_LIMIT)
    .join('\n')
    .slice(0, LONG_POST_CHAR_LIMIT);
  return { long, preview: `${clipped}…` };
}

function renderTextWithSeqRefs(
  text: string,
  refs: readonly number[],
  validSeqs: ReadonlySet<number>,
  onJumpToSeq: (seq: number) => void,
) {
  if (!refs.length) return text;
  const targets = new Set(refs);
  const parts = text.split(/(#\d+)/g);
  return parts.map((part, idx) => {
    const match = /^#(\d+)$/.exec(part);
    if (match) {
      const seq = Number(match[1]);
      if (targets.has(seq) && validSeqs.has(seq)) {
        return (
          <button
            key={`${seq}-${idx}`}
            type="button"
            className={styles.seqRefLink}
            data-testid={`swarm-board-ref-${seq}`}
            onClick={() => onJumpToSeq(seq)}
          >
            #{seq}
          </button>
        );
      }
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

export function SwarmBoardTab({
  composerDraft,
  setComposerDraft,
  composerTarget,
  setComposerTarget,
  composerSending,
  setComposerSending,
  posts,
  members,
  head,
  lastSeenHead,
  onMarkCaughtUp,
  fromFilter,
  onFromFilterChange,
  jumpTargetSeq,
  onJumpHandled,
  onPostBoardMessage,
  onSendDirectMessage,
}: SwarmBoardTabProps) {
  const { t } = useI18n();
  const [search, setSearch] = useState('');
  const [toFilter, setToFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState<'' | TypedBoardMessageType>('');
  const [follow, setFollow] = useState(true);
  const [expandedSeqs, setExpandedSeqs] = useState<Record<number, boolean>>({});
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [composerError, setComposerError] = useState<string | null>(null);
  const postRefs = useRef<Map<number, HTMLElement>>(new Map());
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const directableWorkers = useMemo(
    () =>
      members.filter(
        (m) =>
          m.name !== 'coordinator' &&
          m.state !== 'killed' &&
          (m.canReceiveDirectMessage ?? m.state !== 'stopped'),
      ),
    [members],
  );

  const recipientMissing =
    composerTarget !== '' &&
    !directableWorkers.some((m) => m.name === composerTarget);
  const canSend =
    !composerSending &&
    !!composerDraft.trim() &&
    (composerTarget
      ? !recipientMissing && !!onSendDirectMessage
      : !!onPostBoardMessage);

  const handleComposerSend = async () => {
    if (!canSend) return;
    setComposerSending(true);
    setComposerError(null);
    try {
      if (composerTarget) {
        await onSendDirectMessage?.(composerTarget, composerDraft.trim());
      } else {
        // Indentation and blank lines determine which mentions are code.
        await onPostBoardMessage?.(composerDraft);
      }
      setComposerDraft('');
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : String(err));
    } finally {
      setComposerSending(false);
    }
  };

  const memberByLower = useMemo(
    () => new Map(members.map((m) => [m.name.toLowerCase(), m] as const)),
    [members],
  );

  const validSeqs = useMemo(
    () => new Set(posts.map((post) => post.seq)),
    [posts],
  );

  const resolvedFailSeqs = useMemo(() => getResolvedFailSeqSet(posts), [posts]);

  const hasTypedPosts = useMemo(
    () => posts.some((post) => isTypedMessageType(post.messageType)),
    [posts],
  );

  const senders = useMemo(() => {
    const set = new Set<string>();
    for (const post of posts) set.add(post.agent);
    if (fromFilter) set.add(fromFilter);
    return [...set];
  }, [fromFilter, posts]);

  const recipients = useMemo(() => {
    const set = new Set<string>();
    let hasAll = false;
    for (const post of posts) {
      if (post.all) hasAll = true;
      for (const m of post.mentions) set.add(m);
    }
    const list = [...set].sort();
    return hasAll ? ['all', ...list] : list;
  }, [posts]);

  const filteredPosts = useMemo(() => {
    const q = search.trim().toLowerCase();
    const fromLower = fromFilter.toLowerCase();
    const toLower = toFilter.toLowerCase();

    return posts.filter((post) => {
      if (fromLower && post.agent.toLowerCase() !== fromLower) return false;
      if (typeFilter && post.messageType !== typeFilter) return false;
      if (toLower) {
        if (toLower === 'all') {
          if (!post.all) return false;
        } else if (!post.mentions.some((m) => m.toLowerCase() === toLower)) {
          return false;
        }
      }
      if (q) {
        const seqStr = `#${post.seq}`;
        const matches =
          post.text.toLowerCase().includes(q) ||
          post.agent.toLowerCase().includes(q) ||
          seqStr.includes(q) ||
          post.mentions.some((m) => m.toLowerCase().includes(q)) ||
          Boolean(post.scope?.toLowerCase().includes(q)) ||
          Boolean(post.basis?.toLowerCase().includes(q));
        if (!matches) return false;
      }
      return true;
    });
  }, [fromFilter, posts, search, toFilter, typeFilter]);

  const jumpToSeq = (seq: number) => {
    const currentlyVisible = filteredPosts.some((p) => p.seq === seq);
    if (!currentlyVisible) {
      setSearch('');
      onFromFilterChange('');
      setToFilter('');
      setTypeFilter('');
    }
    setFollow(false);
    setHighlightedSeq(seq);
    window.setTimeout(() => {
      const node = postRefs.current.get(seq);
      if (node && typeof node.scrollIntoView === 'function') {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 0);
  };

  useEffect(() => {
    if (jumpTargetSeq === null) return;
    jumpToSeq(jumpTargetSeq);
    onJumpHandled();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTargetSeq]);

  useEffect(() => {
    if (highlightedSeq === null) return;
    const timer = window.setTimeout(() => {
      setHighlightedSeq((cur) => (cur === highlightedSeq ? null : cur));
    }, 2_200);
    return () => window.clearTimeout(timer);
  }, [highlightedSeq]);

  useEffect(() => {
    if (!follow) return;
    if (
      bottomRef.current &&
      typeof bottomRef.current.scrollIntoView === 'function'
    ) {
      bottomRef.current.scrollIntoView({ behavior: 'auto', block: 'end' });
    }
  }, [follow, head, filteredPosts.length]);

  const firstUnreadIndex = useMemo(
    () => filteredPosts.findIndex((p) => p.seq > lastSeenHead),
    [filteredPosts, lastSeenHead],
  );

  return (
    <>
      <div className={styles.toolbar} data-testid="swarm-board-toolbar">
        <div className={styles.searchField}>
          <SearchIcon className={styles.searchFieldIcon} aria-hidden="true" />
          <input
            type="search"
            className={styles.searchInput}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('swarm.board.searchPlaceholder')}
            aria-label={t('swarm.board.searchPlaceholder')}
            data-testid="swarm-board-search"
          />
        </div>

        <select
          className={styles.filterSelect}
          value={fromFilter}
          onChange={(e) => onFromFilterChange(e.target.value)}
          aria-label={t('swarm.board.fromLabel')}
          data-testid="swarm-board-from-filter"
        >
          <option value="">
            {t('swarm.board.fromLabel')}: {t('swarm.board.allFilter')}
          </option>
          {senders.map((sender) => (
            <option key={sender} value={sender}>
              @{sender}
            </option>
          ))}
        </select>

        <select
          className={styles.filterSelect}
          value={toFilter}
          onChange={(e) => setToFilter(e.target.value)}
          aria-label={t('swarm.board.toLabel')}
          data-testid="swarm-board-to-filter"
        >
          <option value="">
            {t('swarm.board.toLabel')}: {t('swarm.board.allFilter')}
          </option>
          {recipients.map((target) => (
            <option key={target} value={target}>
              @{target}
            </option>
          ))}
        </select>

        {(hasTypedPosts || typeFilter !== '') && (
          <select
            className={styles.filterSelect}
            value={typeFilter}
            onChange={(e) =>
              setTypeFilter(e.target.value as '' | TypedBoardMessageType)
            }
            aria-label={t('swarm.board.typeLabel')}
            data-testid="swarm-board-type-filter"
          >
            <option value="">
              {t('swarm.board.typeLabel')}: {t('swarm.board.allFilter')}
            </option>
            <option value="fact">{t('swarm.board.type.fact')}</option>
            <option value="fail">{t('swarm.board.type.fail')}</option>
            <option value="patch_summary">
              {t('swarm.board.type.patch_summary')}
            </option>
          </select>
        )}

        <button
          type="button"
          className={styles.toggleButton}
          aria-pressed={follow}
          data-testid="swarm-board-follow"
          onClick={() => {
            const next = !follow;
            setFollow(next);
            if (next && head > lastSeenHead) {
              onMarkCaughtUp(head);
            }
          }}
        >
          {t('swarm.board.follow')}
        </button>
      </div>

      {posts.length === 0 ? (
        <div className={styles.emptyCard}>{t('swarm.board.empty')}</div>
      ) : filteredPosts.length === 0 ? (
        <div className={styles.emptyCard}>{t('swarm.board.noMatches')}</div>
      ) : (
        <div className={styles.boardList} data-testid="swarm-board-list">
          {filteredPosts.map((post, index) => {
            const sender = memberByLower.get(post.agent.toLowerCase());
            const color = sender
              ? getSwarmMemberColor(sender)
              : getSwarmMemberColor({ name: post.agent, role: 'worker' });
            const { long, preview } = previewPost(post.text);
            const expanded = Boolean(expandedSeqs[post.seq]);
            const displayText = long && !expanded ? preview : post.text;
            const targetLabel = post.all
              ? '@all'
              : post.mentions.length > 0
                ? post.mentions.map((m) => `@${m}`).join(', ')
                : t('swarm.board.broadcastTarget');
            const typedType = isTypedMessageType(post.messageType)
              ? post.messageType
              : undefined;
            const isFailResolved =
              typedType === 'fail' && resolvedFailSeqs.has(post.seq);
            const scopeText = post.scope?.trim() || undefined;
            const basisText = post.basis?.trim() || undefined;
            // `basis` is unbounded on the wire, so it shares the body's gate:
            // a long basis alone must still offer the collapse control.
            const collapsible =
              long || (basisText?.length ?? 0) > LONG_POST_CHAR_LIMIT;
            const attachmentPath = post.attachmentPath?.trim() || undefined;
            const resolvesFailSeqs = post.resolvesFailSeqs?.length
              ? [...new Set(post.resolvesFailSeqs)]
              : [];
            const hasProvenanceFooter = Boolean(
              basisText || resolvesFailSeqs.length > 0 || attachmentPath,
            );

            return (
              <Fragment key={post.seq}>
                {index === firstUnreadIndex && (
                  <div
                    className={styles.newDivider}
                    data-testid="swarm-board-new-divider"
                  >
                    <span>{t('swarm.board.newDivider')}</span>
                    <button
                      type="button"
                      className={styles.inlineActionLink}
                      onClick={() => onMarkCaughtUp(head)}
                    >
                      {t('swarm.board.markCaughtUp')}
                    </button>
                  </div>
                )}

                <article
                  ref={(el) => {
                    if (el) {
                      postRefs.current.set(post.seq, el);
                    } else {
                      postRefs.current.delete(post.seq);
                    }
                  }}
                  className={`${styles.boardPostCard} ${
                    highlightedSeq === post.seq
                      ? styles.boardPostHighlighted
                      : ''
                  }`}
                  style={{ borderLeftColor: color }}
                  data-kind={post.kind ?? 'post'}
                  data-message-type={typedType}
                  data-fail-resolved={isFailResolved ? 'true' : undefined}
                  data-testid={`swarm-board-post-${post.seq}`}
                  data-highlighted={
                    highlightedSeq === post.seq ? 'true' : undefined
                  }
                >
                  <div className={styles.postHeader}>
                    <div className={styles.postRoute}>
                      <span
                        className={styles.avatarDot}
                        style={{ backgroundColor: color }}
                        aria-hidden="true"
                      />
                      <span className={styles.postSender}>@{post.agent}</span>
                      <span className={styles.postArrow} aria-hidden="true">
                        →
                      </span>
                      <span className={styles.postTarget}>{targetLabel}</span>
                      {post.kind === 'brief' && (
                        <span className={styles.statePill} data-tone="live">
                          {t('swarm.board.kindBrief')}
                        </span>
                      )}
                      {post.kind === 'system' && (
                        <span className={styles.statePill} data-tone="idle">
                          {t('swarm.board.kindSystem')}
                        </span>
                      )}
                      {typedType && (
                        <span
                          className={styles.evidencePill}
                          data-evidence={typedType}
                          data-message-type={typedType}
                          data-testid={`swarm-post-${post.seq}-type`}
                        >
                          {t(`swarm.board.type.${typedType}`)}
                        </span>
                      )}
                      {isFailResolved && (
                        <span
                          className={styles.evidencePill}
                          data-evidence="resolved"
                          data-testid={`swarm-post-${post.seq}-resolved`}
                        >
                          {t('swarm.board.failResolved')}
                        </span>
                      )}
                      {scopeText && (
                        <span
                          className={styles.scopeChip}
                          title={scopeText}
                          data-testid={`swarm-post-${post.seq}-scope`}
                        >
                          {scopeText}
                        </span>
                      )}
                    </div>

                    <div className={styles.postMeta}>
                      <span className={styles.seqBadge}>#{post.seq}</span>
                      <span>
                        {formatRelativeTime(new Date(post.ts).toISOString(), t)}
                      </span>
                    </div>
                  </div>

                  <p className={styles.postBody}>
                    {renderTextWithSeqRefs(
                      displayText,
                      post.refs,
                      validSeqs,
                      jumpToSeq,
                    )}
                  </p>

                  {collapsible && (
                    <button
                      type="button"
                      className={styles.inlineActionLink}
                      onClick={() =>
                        setExpandedSeqs((prev) => ({
                          ...prev,
                          [post.seq]: !prev[post.seq],
                        }))
                      }
                    >
                      {expanded
                        ? t('swarm.board.collapsePost')
                        : t('swarm.board.expandPost')}
                    </button>
                  )}

                  {hasProvenanceFooter && (
                    <div className={styles.postProvenanceFooter}>
                      {basisText && (
                        <p
                          className={styles.postBasisLine}
                          data-testid={`swarm-post-${post.seq}-basis`}
                        >
                          <span className={styles.postBasisLabel}>
                            {t('swarm.board.basisLabel')}:
                          </span>
                          {collapsible && !expanded
                            ? summarizeOneLine(basisText, LONG_POST_CHAR_LIMIT)
                            : basisText}
                        </p>
                      )}
                      {(resolvesFailSeqs.length > 0 || attachmentPath) && (
                        <div className={styles.postFooterChips}>
                          {resolvesFailSeqs.map((failSeq) => (
                            <button
                              key={failSeq}
                              type="button"
                              className={styles.resolvesFailChip}
                              data-testid={`swarm-post-${post.seq}-resolves-${failSeq}`}
                              onClick={() => jumpToSeq(failSeq)}
                            >
                              {t('swarm.board.resolvesFail', { seq: failSeq })}
                            </button>
                          ))}
                          {attachmentPath && (
                            <span
                              className={styles.attachmentChip}
                              title={attachmentPath}
                              data-testid={`swarm-post-${post.seq}-attachment`}
                            >
                              <PaperclipIcon size={11} aria-hidden="true" />
                              <span className={styles.attachmentChipText}>
                                {t('swarm.board.attachmentLabel')}:{' '}
                                {getAttachmentLabel(attachmentPath)}
                              </span>
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              </Fragment>
            );
          })}
          <div ref={bottomRef} />
        </div>
      )}

      {(onPostBoardMessage || onSendDirectMessage) && (
        <form
          className={styles.boardComposer}
          data-testid="swarm-board-composer"
          onSubmit={(e) => {
            e.preventDefault();
            void handleComposerSend();
          }}
        >
          <div className={styles.boardComposerRow}>
            {(composerTarget ||
              (onSendDirectMessage && directableWorkers.length > 0)) && (
              <select
                className={styles.filterSelect}
                aria-label={t('swarm.board.composerTarget')}
                value={composerTarget}
                disabled={composerSending}
                onChange={(e) => {
                  setComposerTarget(e.target.value);
                  setComposerError(null);
                }}
                data-testid="swarm-composer-target"
              >
                <option value="" disabled={!onPostBoardMessage}>
                  {t('swarm.board.composerPublic')}
                </option>
                {recipientMissing && (
                  <option value={composerTarget} disabled>
                    @{composerTarget}
                  </option>
                )}
                {directableWorkers.map((w) => (
                  <option key={w.name} value={w.name}>
                    @{w.name}
                  </option>
                ))}
              </select>
            )}
            <Textarea
              rows={1}
              className={styles.boardComposerInput}
              value={composerDraft}
              onChange={(e) => setComposerDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key !== 'Enter' ||
                  e.shiftKey ||
                  e.nativeEvent.isComposing ||
                  e.nativeEvent.keyCode === 229
                )
                  return;
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }}
              placeholder={
                composerTarget === ''
                  ? t('swarm.board.composerPlaceholder')
                  : t('swarm.board.composerDirectPlaceholder', {
                      member: composerTarget,
                    })
              }
              // readOnly, not disabled: disabling the focused control drops
              // focus to <body>, so the caret would be lost after every send.
              readOnly={composerSending}
              data-testid="swarm-composer-input"
            />
            <button
              type="submit"
              className={styles.boardComposerSend}
              disabled={!canSend}
              data-testid="swarm-composer-send"
            >
              {t('swarm.board.composerSend')}
            </button>
          </div>
          {(recipientMissing || composerError) && (
            <div className={styles.boardComposerError} role="alert">
              {recipientMissing
                ? t('swarm.board.recipientMissing')
                : composerError}
            </div>
          )}
        </form>
      )}
    </>
  );
}
