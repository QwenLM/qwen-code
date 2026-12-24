/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState } from 'react';
import { SmilePlusIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { extractPrActionErrorMessage } from '../sidebar/session-pr-actions';
import {
  PR_REACTION_CONTENTS,
  type PrReactionContent,
  type PrReactionGroup,
} from './pr-discussion-types';
import styles from './PrReactionBar.module.css';

const REACTION_EMOJI: Readonly<Record<PrReactionContent, string>> = {
  THUMBS_UP: '👍',
  THUMBS_DOWN: '👎',
  LAUGH: '😄',
  HOORAY: '🎉',
  CONFUSED: '😕',
  HEART: '❤️',
  ROCKET: '🚀',
  EYES: '👀',
};

export interface PrReactionBarProps {
  subjectId?: string;
  reactionGroups?: readonly PrReactionGroup[];
  canReact?: boolean;
  onToggleReaction?: (
    subjectId: string,
    content: PrReactionContent,
    action: 'add' | 'remove',
  ) => Promise<void>;
}

export function PrReactionBar({
  subjectId,
  reactionGroups,
  canReact = false,
  onToggleReaction,
}: PrReactionBarProps) {
  const { t } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pendingContents, setPendingContents] = useState<
    ReadonlySet<PrReactionContent>
  >(() => new Set());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const pendingRef = useRef<Set<PrReactionContent>>(new Set());
  const containerRef = useRef<HTMLDivElement | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  useEffect(() => {
    setPickerOpen(false);
    setErrorMessage(null);
    pendingRef.current.clear();
    setPendingContents(new Set());
  }, [subjectId]);

  useEffect(() => {
    if (!pickerOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setPickerOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setPickerOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [pickerOpen]);

  const groups = reactionGroups ?? [];
  const interactive = Boolean(canReact && onToggleReaction && subjectId);
  if (groups.length === 0 && !interactive) {
    return null;
  }

  const reactedMap = new Map<PrReactionContent, boolean>();
  for (const group of groups) {
    reactedMap.set(group.content, group.viewerHasReacted);
  }

  const handleToggle = async (content: PrReactionContent) => {
    if (!interactive || !subjectId || !onToggleReaction) return;
    // Serialize toggles on the same subject so out-of-order responses cannot
    // overwrite each other's authoritative server reactionGroups snapshot.
    if (pendingRef.current.size > 0) return;
    const action: 'add' | 'remove' = reactedMap.get(content) ? 'remove' : 'add';
    pendingRef.current.add(content);
    setPendingContents(new Set(pendingRef.current));
    setErrorMessage(null);
    setPickerOpen(false);
    try {
      await onToggleReaction(subjectId, content, action);
    } catch (err) {
      if (aliveRef.current) {
        setErrorMessage(
          extractPrActionErrorMessage(err) ||
            t('prPanel.discussion.reaction.failed'),
        );
      }
    } finally {
      pendingRef.current.delete(content);
      if (aliveRef.current) {
        setPendingContents(new Set(pendingRef.current));
      }
    }
  };

  const anyPending = pendingContents.size > 0;
  const testSubject = subjectId ?? 'readonly';

  return (
    <div
      ref={containerRef}
      className={styles.wrap}
      data-testid={`pr-reaction-bar-${testSubject}`}
    >
      <div className={styles.row}>
        {groups.map((group) => {
          const emoji = REACTION_EMOJI[group.content];
          const busy = pendingContents.has(group.content);
          if (!interactive) {
            return (
              <span
                key={group.content}
                className={`${styles.pill} ${
                  group.viewerHasReacted ? styles.pillActive : ''
                }`}
                data-testid={`pr-reaction-pill-${testSubject}-${group.content}`}
              >
                <span aria-hidden="true">{emoji}</span>
                <span className={styles.count}>{group.count}</span>
              </span>
            );
          }
          return (
            <button
              key={group.content}
              type="button"
              className={`${styles.pill} ${styles.pillInteractive} ${
                group.viewerHasReacted ? styles.pillActive : ''
              }`}
              aria-pressed={group.viewerHasReacted}
              aria-label={t('prPanel.discussion.reaction.toggleAria', {
                emoji,
                count: group.count,
              })}
              disabled={anyPending}
              aria-busy={busy || undefined}
              data-testid={`pr-reaction-pill-${testSubject}-${group.content}`}
              onClick={() => void handleToggle(group.content)}
            >
              <span aria-hidden="true">{emoji}</span>
              <span className={styles.count}>{group.count}</span>
            </button>
          );
        })}

        {interactive && (
          <button
            type="button"
            className={styles.addBtn}
            disabled={anyPending}
            aria-expanded={pickerOpen}
            aria-label={t('prPanel.discussion.reaction.addAria')}
            title={t('prPanel.discussion.reaction.addAria')}
            data-testid={`pr-reaction-add-${testSubject}`}
            onClick={() => setPickerOpen((open) => !open)}
          >
            <SmilePlusIcon size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      {interactive && pickerOpen && (
        <div
          className={styles.picker}
          role="group"
          aria-label={t('prPanel.discussion.reaction.pickerAria')}
          data-testid={`pr-reaction-picker-${testSubject}`}
        >
          {PR_REACTION_CONTENTS.map((content) => {
            const emoji = REACTION_EMOJI[content];
            const active = reactedMap.get(content) === true;
            return (
              <button
                key={content}
                type="button"
                className={`${styles.pickerBtn} ${
                  active ? styles.pickerBtnActive : ''
                }`}
                aria-pressed={active}
                aria-label={emoji}
                disabled={anyPending}
                data-testid={`pr-reaction-option-${testSubject}-${content}`}
                onClick={() => void handleToggle(content)}
              >
                <span aria-hidden="true">{emoji}</span>
              </button>
            );
          })}
        </div>
      )}

      {errorMessage && (
        <p
          className={styles.errorText}
          role="alert"
          data-testid={`pr-reaction-error-${testSubject}`}
        >
          {errorMessage}
        </p>
      )}
    </div>
  );
}
