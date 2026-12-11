/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { SearchIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import { getShadowAwareActiveElement } from '../utils/dom';
import { formatRelativeTime } from '../utils/formatRelativeTime';
import styles from './SplitView.module.css';

export interface SplitViewSessionPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled: boolean;
  sessions: readonly DaemonSessionSummary[];
  showWorkspaceTag: boolean;
  workspaceLabelFor: (cwd?: string) => string | undefined;
  titleFor: (session: DaemonSessionSummary) => string;
  onSelectSession: (sessionId: string) => void;
}

function sessionBranchName(session: DaemonSessionSummary): string | undefined {
  return (
    session.worktree?.branch || session.worktree?.slug || session.branch?.name
  );
}

/**
 * Searchable, keyboard-navigable session picker for adding panes to Split View.
 * Preserves the caller's session ordering while filtering by title, session ID,
 * workspace label, or git branch.
 */
export const SplitViewSessionPicker = forwardRef<
  HTMLDivElement,
  SplitViewSessionPickerProps
>(function SplitViewSessionPicker(
  {
    open,
    onOpenChange,
    disabled,
    sessions,
    showWorkspaceTag,
    workspaceLabelFor,
    titleFor,
    onSelectSession,
  },
  forwardedRef,
) {
  const { t } = useI18n();
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Map<string, HTMLLIElement>>(new Map());
  const pointerInsideRef = useRef(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);

  const setWrapNode = useCallback(
    (node: HTMLDivElement | null) => {
      wrapRef.current = node;
      if (typeof forwardedRef === 'function') {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef],
  );

  const filteredSessions = useMemo(() => {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return sessions;
    return sessions.filter((session) => {
      if (titleFor(session).toLowerCase().includes(trimmed)) return true;
      if (session.sessionId.toLowerCase().includes(trimmed)) return true;
      const ws = showWorkspaceTag
        ? workspaceLabelFor(session.workspaceCwd)?.toLowerCase()
        : undefined;
      if (ws?.includes(trimmed)) return true;
      const branch = sessionBranchName(session)?.toLowerCase();
      if (branch?.includes(trimmed)) return true;
      return false;
    });
  }, [query, sessions, showWorkspaceTag, titleFor, workspaceLabelFor]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setActiveIndex(-1);
      return;
    }
    searchInputRef.current?.focus({ preventScroll: true });
  }, [open]);

  // Keep activeIndex in bounds as the filtered list updates without resetting
  // keyboard navigation while the query stays unchanged.
  useEffect(() => {
    if (!open) return;
    setActiveIndex((prev) => {
      if (filteredSessions.length === 0) return -1;
      if (prev >= filteredSessions.length) return filteredSessions.length - 1;
      return prev;
    });
  }, [open, filteredSessions.length]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const active = filteredSessions[activeIndex];
    if (!active) return;
    optionRefs.current.get(active.sessionId)?.scrollIntoView?.({
      block: 'nearest',
    });
  }, [open, activeIndex, filteredSessions]);

  const closeAndRefocus = useCallback(() => {
    const active = getShadowAwareActiveElement(wrapRef.current);
    const focusInside =
      active instanceof Node && Boolean(wrapRef.current?.contains(active));
    onOpenChange(false);
    if (focusInside) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (event: MouseEvent) => {
      const target = (event.composedPath?.()[0] ?? event.target) as Node | null;
      if (wrapRef.current && target && !wrapRef.current.contains(target)) {
        onOpenChange(false);
        return;
      }
      pointerInsideRef.current = true;
    };
    const onMouseUp = () => {
      pointerInsideRef.current = false;
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        closeAndRefocus();
      }
    };
    // Tabbing out must close too: the option rows are not focusable, so focus
    // leaves the popover while `pickerOpen` would otherwise stay true and gate
    // every Split View chord (see useSplitViewShortcuts).
    const onFocusOut = (event: FocusEvent) => {
      const next = (event.composedPath?.()[0] ?? event.target) as Node | null;
      const related = event.relatedTarget as Node | null;
      // Pressing a non-focusable option row blurs the input toward the nearest
      // focusable ancestor (or nothing at all). Closing on that would unmount
      // the row before its click lands and retarget the click to an ancestor,
      // so a pointer press inside the picker never counts as leaving it.
      if (pointerInsideRef.current) return;
      if (!related) return;
      if (wrapRef.current?.contains(related)) return;
      // Only close when focus actually left this picker, not on unrelated
      // focus moves elsewhere in the shell.
      if (!next || !wrapRef.current?.contains(next)) return;
      onOpenChange(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      pointerInsideRef.current = false;
      document.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [open, onOpenChange, closeAndRefocus]);

  const selectSession = useCallback(
    (sessionId: string) => {
      onSelectSession(sessionId);
      // Both keyboard exits restore the trigger: the focused search input is
      // about to unmount, which would otherwise drop focus to <body>.
      closeAndRefocus();
    },
    [closeAndRefocus, onSelectSession],
  );

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    // Only plain keypresses drive list navigation. Modified combos are OS/text
    // shortcuts (Cmd+↓ = caret to end, Shift+↑/↓ = extend selection) and must
    // reach the search input untouched — see useListboxKeyboard.
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
      return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (filteredSessions.length === 0) return;
      setActiveIndex((prev) =>
        prev < 0 ? 0 : (prev + 1) % filteredSessions.length,
      );
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (filteredSessions.length === 0) return;
      setActiveIndex((prev) =>
        prev <= 0 ? filteredSessions.length - 1 : prev - 1,
      );
      return;
    }
    if (event.key === 'Enter') {
      if (activeIndex < 0 || activeIndex >= filteredSessions.length) return;
      event.preventDefault();
      selectSession(filteredSessions[activeIndex].sessionId);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeAndRefocus();
    }
  };

  const handleTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
      return;
    if (!open && event.key === 'ArrowDown') {
      event.preventDefault();
      onOpenChange(true);
    }
  };

  const activeSession =
    activeIndex >= 0 ? filteredSessions[activeIndex] : undefined;
  const activeOptionId = activeSession
    ? `${baseId}-opt-${activeSession.sessionId}`
    : undefined;

  return (
    <div className={styles.addWrap} ref={setWrapNode}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.addButton}
        disabled={disabled}
        onClick={() => onOpenChange(!open)}
        onKeyDown={handleTriggerKeyDown}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listboxId : undefined}
      >
        + {t('splitView.addPane')}
      </button>
      {open && (
        <div className={styles.pickerPanel} data-testid="split-session-picker">
          <div className={styles.pickerSearchWrap}>
            <SearchIcon
              size={13}
              className={styles.pickerSearchIcon}
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="text"
              role="combobox"
              aria-expanded={true}
              className={styles.pickerSearchInput}
              value={query}
              onChange={(event) => {
                const next = event.target.value;
                setQuery(next);
                setActiveIndex(next.trim().length > 0 ? 0 : -1);
              }}
              onKeyDown={handleSearchKeyDown}
              placeholder={t('splitView.pickerSearchPlaceholder')}
              aria-label={t('splitView.pickerSearchLabel')}
              aria-autocomplete="list"
              aria-controls={listboxId}
              aria-activedescendant={activeOptionId}
              data-testid="split-picker-search"
            />
          </div>
          <ul id={listboxId} className={styles.picker} role="listbox">
            {sessions.length === 0 ? (
              <li className={styles.pickerEmpty} role="presentation">
                {t('splitView.noOtherSessions')}
              </li>
            ) : filteredSessions.length === 0 ? (
              <li className={styles.pickerEmpty} role="presentation">
                {t('splitView.pickerNoMatches')}
              </li>
            ) : (
              filteredSessions.map((session, index) => {
                const wsLabel = showWorkspaceTag
                  ? workspaceLabelFor(session.workspaceCwd)
                  : undefined;
                const waiting =
                  Boolean(session.isWaitingForPermission) ||
                  Boolean(session.isWaitingForUserQuestion);
                const running = !waiting && Boolean(session.hasActivePrompt);
                const statusText = waiting
                  ? t('splitView.paneStatusApproval')
                  : running
                    ? t('splitView.paneStatusRunning')
                    : '';
                const timeText = session.updatedAt
                  ? formatRelativeTime(session.updatedAt, t)
                  : '';
                const metaText = [statusText, timeText]
                  .filter(Boolean)
                  .join(' · ');
                const highlighted = index === activeIndex;
                const optionId = `${baseId}-opt-${session.sessionId}`;
                const wsId = wsLabel
                  ? `${baseId}-ws-${session.sessionId}`
                  : undefined;
                const metaId = metaText
                  ? `${baseId}-meta-${session.sessionId}`
                  : undefined;
                const describedBy =
                  [wsId, metaId].filter(Boolean).join(' ') || undefined;
                const title = titleFor(session);

                return (
                  // The option row itself is the accessible target: no
                  // interactive descendant, so aria-activedescendant resolves
                  // to the element carrying the label/description and the row
                  // never steals a tab stop (see dialogs/SessionRow).
                  // aria-selected marks a chosen value, not the roving cursor,
                  // and this picker has no persisted choice — the highlight is
                  // conveyed by aria-activedescendant on the search input.
                  <li
                    key={session.sessionId}
                    id={optionId}
                    ref={(el) => {
                      if (el) optionRefs.current.set(session.sessionId, el);
                      else optionRefs.current.delete(session.sessionId);
                    }}
                    role="option"
                    aria-label={title}
                    aria-describedby={describedBy}
                    className={`${styles.pickerItem} ${
                      highlighted ? styles.pickerItemActive : ''
                    }`.trim()}
                    onMouseMove={() => setActiveIndex(index)}
                    onClick={() => selectSession(session.sessionId)}
                  >
                    <span className={styles.pickerItemMain}>
                      {(waiting || running) && (
                        <span
                          className={`${styles.pickerStatusDot} ${
                            waiting
                              ? styles.tabStatusApproval
                              : styles.tabStatusRunning
                          }`}
                          data-picker-status={waiting ? 'approval' : 'running'}
                          aria-hidden="true"
                        />
                      )}
                      <span className={styles.pickerItemTitle}>{title}</span>
                      {wsLabel && (
                        <span id={wsId} className={styles.pickerWorkspace}>
                          {wsLabel}
                        </span>
                      )}
                    </span>
                    {metaText && (
                      <span id={metaId} className={styles.pickerItemMeta}>
                        {metaText}
                      </span>
                    )}
                  </li>
                );
              })
            )}
          </ul>
        </div>
      )}
    </div>
  );
});

SplitViewSessionPicker.displayName = 'SplitViewSessionPicker';
