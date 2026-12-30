/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { FREQUENT_INPUT_HISTORY_MIN_COUNT } from '@qwen-code/qwen-code-core/utils/input-history.js';
import type {
  InputHistoryMatchSection,
  RankedInputHistoryMatch,
} from '../../utils/inputHistoryTypes';
import {
  ArrowUpIcon,
  CornerDownLeftIcon,
  EllipsisIcon,
  PinIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { stripReplyQuotesForPreview } from '../../utils/reply-quote';
import styles from './HistorySearchPanel.module.css';

export interface HistorySearchPanelProps {
  isMobile: boolean;
  disabled?: boolean;
  sendDisabled?: boolean;
  searchQuery: string;
  searchMatches: readonly string[];
  searchItems?: readonly RankedInputHistoryMatch[];
  canManageHistory?: boolean;
  searchActiveIndex: number;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchUiRef: RefObject<HTMLDivElement | null>;
  onSearchInput: (event: ChangeEvent<HTMLInputElement>) => void;
  onSearchCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => void;
  onSearchKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onClose: (restoreDraft: boolean, keepFocus?: boolean) => void;
  onSelect: (text: string) => void;
  onSend: (text: string) => void;
  onTogglePin?: (text: string, pinned: boolean) => void;
  onDelete?: (text: string) => void;
}

function sectionTitleKey(section: InputHistoryMatchSection) {
  switch (section) {
    case 'pinned':
      return 'editor.historySection.pinned' as const;
    case 'frequent':
      return 'editor.historySection.frequent' as const;
    case 'recent':
      return 'editor.historySection.recent' as const;
    case 'search':
      return null;
  }
}

export function HistorySearchPanel({
  isMobile,
  disabled = false,
  sendDisabled = false,
  searchQuery,
  searchMatches,
  searchItems,
  canManageHistory = false,
  searchActiveIndex,
  searchInputRef,
  searchUiRef,
  onSearchInput,
  onSearchCompositionEnd,
  onSearchKeyDown,
  onClose,
  onSelect,
  onSend,
  onTogglePin,
  onDelete,
}: HistorySearchPanelProps) {
  const { t } = useI18n();
  const listboxId = useId();
  const activeRowRef = useRef<HTMLDivElement | null>(null);
  const expandedEntryRef = useRef<HTMLDivElement | null>(null);
  const [menuOpenFor, setMenuOpenFor] = useState<string | null>(null);
  const [confirmDeleteFor, setConfirmDeleteFor] = useState<string | null>(null);

  const items: readonly RankedInputHistoryMatch[] =
    searchItems ??
    Array.from(new Set(searchMatches)).map((text) => ({
      item: { text, count: 1, lastUsedAt: 0 },
      section: 'recent',
    }));

  const showSectionHeaders =
    searchQuery.trim().length === 0 &&
    items.some(
      (entry) => entry.section === 'pinned' || entry.section === 'frequent',
    );

  useEffect(() => {
    const node = activeRowRef.current;
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [searchActiveIndex, items.length]);

  useEffect(() => {
    if (!isMobile) return;
    setMenuOpenFor(null);
    setConfirmDeleteFor(null);
  }, [isMobile, searchQuery]);

  useEffect(() => {
    if (!menuOpenFor) return;
    const node = expandedEntryRef.current;
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [menuOpenFor, confirmDeleteFor]);

  let previousSection: InputHistoryMatchSection | null = null;

  return (
    <div
      ref={searchUiRef}
      className={`${styles.searchPanel} ${
        isMobile ? styles.searchPanelMobile : ''
      }`}
      data-web-shell-composer-history-panel
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <div className={styles.searchBar}>
        <span className={styles.searchLabel}>
          {t(isMobile ? 'composerMobile.history' : 'editor.searchLabel')}
        </span>
        <input
          ref={searchInputRef}
          className={styles.searchInput}
          data-web-shell-composer-history-search
          role="combobox"
          aria-expanded={true}
          aria-autocomplete="list"
          aria-controls={items.length > 0 ? listboxId : undefined}
          aria-activedescendant={
            items.length > 0 &&
            searchActiveIndex >= 0 &&
            searchActiveIndex < items.length
              ? `${listboxId}-option-${searchActiveIndex}`
              : undefined
          }
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="search"
          value={searchQuery}
          onChange={onSearchInput}
          onCompositionEnd={onSearchCompositionEnd}
          onKeyDown={onSearchKeyDown}
          placeholder={t('editor.searchPlaceholder')}
        />
        {isMobile && (
          <button
            type="button"
            className={styles.closeBtn}
            aria-label={t('common.close')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onClose(true)}
          >
            <XIcon />
          </button>
        )}
      </div>
      {items.length > 0 ? (
        <div
          id={listboxId}
          role="listbox"
          aria-label={t('composerMobile.history')}
          className={styles.searchResults}
        >
          {items.map((entry, matchIndex) => {
            const isActive = matchIndex === searchActiveIndex;
            const optionId = `${listboxId}-option-${matchIndex}`;
            const textId = `${listboxId}-text-${matchIndex}`;
            const headerKey =
              showSectionHeaders && entry.section !== previousSection
                ? sectionTitleKey(entry.section)
                : null;
            previousSection = entry.section;
            const isPinned = entry.item.pinned === true;
            const rowMenuOpen = isMobile && menuOpenFor === entry.item.text;
            const confirmingDelete =
              rowMenuOpen && confirmDeleteFor === entry.item.text;
            const actionsId = `${listboxId}-actions-${matchIndex}`;

            return (
              <div
                key={entry.item.text}
                ref={rowMenuOpen ? expandedEntryRef : undefined}
                data-web-shell-history-item
              >
                {headerKey && (
                  <div
                    className={styles.sectionHeader}
                    data-web-shell-history-section={entry.section}
                  >
                    {t(headerKey)}
                  </div>
                )}
                <div
                  id={optionId}
                  role="option"
                  aria-selected={isActive}
                  ref={isActive ? activeRowRef : undefined}
                  className={`${styles.searchResultRow} ${
                    isActive ? styles.searchResultRowActive : ''
                  }`}
                  data-web-shell-history-row
                  data-pinned={isPinned ? 'true' : undefined}
                >
                  <button
                    type="button"
                    className={`${styles.searchResult} ${
                      isActive ? styles.searchResultActive : ''
                    }`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onSelect(entry.item.text)}
                  >
                    <span className={styles.searchResultMarker}>
                      {isActive ? '›' : ''}
                    </span>
                    <span id={textId} className={styles.searchResultText}>
                      {isMobile && isPinned && !showSectionHeaders && (
                        <PinIcon
                          role="img"
                          aria-label={t('editor.historySection.pinned')}
                          className="inline-block me-1 size-3 align-middle"
                        />
                      )}
                      {stripReplyQuotesForPreview(entry.item.text)}
                    </span>
                    {entry.item.count >= FREQUENT_INPUT_HISTORY_MIN_COUNT && (
                      <span
                        className={styles.searchResultCount}
                        data-web-shell-history-count={entry.item.count}
                      >
                        ×{entry.item.count}
                      </span>
                    )}
                  </button>
                  {isMobile ? (
                    <>
                      <button
                        type="button"
                        className={`${styles.mobileRowBtn} ${styles.mobileActionSend}`}
                        data-web-shell-history-send
                        disabled={disabled || sendDisabled}
                        aria-label={t('editor.historySend')}
                        aria-describedby={textId}
                        title={t('editor.historySend')}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => onSend(entry.item.text)}
                      >
                        <ArrowUpIcon aria-hidden="true" />
                      </button>
                      {canManageHistory && (onTogglePin || onDelete) && (
                        <button
                          type="button"
                          className={styles.mobileRowBtn}
                          data-web-shell-history-more
                          aria-label={t('editor.historyMore')}
                          aria-expanded={rowMenuOpen}
                          aria-controls={rowMenuOpen ? actionsId : undefined}
                          aria-describedby={textId}
                          title={t('editor.historyMore')}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            setConfirmDeleteFor(null);
                            setMenuOpenFor(
                              rowMenuOpen ? null : entry.item.text,
                            );
                          }}
                        >
                          <EllipsisIcon aria-hidden="true" />
                        </button>
                      )}
                    </>
                  ) : (
                    <div className={styles.searchResultActions}>
                      {canManageHistory && onTogglePin && (
                        <button
                          type="button"
                          className={`${styles.rowActionBtn} ${
                            isPinned ? styles.rowActionBtnPinned : ''
                          }`}
                          data-web-shell-history-pin
                          aria-label={t(
                            isPinned
                              ? 'editor.historyUnpin'
                              : 'editor.historyPin',
                          )}
                          aria-describedby={textId}
                          title={t(
                            isPinned
                              ? 'editor.historyUnpin'
                              : 'editor.historyPin',
                          )}
                          aria-pressed={isPinned}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() =>
                            onTogglePin(entry.item.text, !isPinned)
                          }
                        >
                          <PinIcon aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        className={`${styles.rowActionBtn} ${styles.rowActionSendBtn}`}
                        data-web-shell-history-send
                        disabled={disabled || sendDisabled}
                        aria-label={t('editor.historySend')}
                        aria-describedby={textId}
                        title={t('editor.historySend')}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => onSend(entry.item.text)}
                      >
                        <CornerDownLeftIcon aria-hidden="true" />
                      </button>
                      {canManageHistory && onDelete && (
                        <button
                          type="button"
                          className={`${styles.rowActionBtn} ${styles.rowActionDeleteBtn}`}
                          data-web-shell-history-delete
                          aria-label={t('editor.historyDelete')}
                          aria-describedby={textId}
                          title={t('editor.historyDelete')}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => onDelete(entry.item.text)}
                        >
                          <Trash2Icon aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {rowMenuOpen && (
                  <div
                    id={actionsId}
                    className={styles.mobileActionBar}
                    data-web-shell-history-actions
                  >
                    {confirmingDelete ? (
                      <>
                        <span className={styles.mobileActionPrompt}>
                          {t('editor.historyDeletePrompt')}
                        </span>
                        <button
                          type="button"
                          className={styles.mobileActionBtn}
                          data-web-shell-history-delete-cancel
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => setConfirmDeleteFor(null)}
                        >
                          {t('editor.historyCancel')}
                        </button>
                        <button
                          type="button"
                          className={`${styles.mobileActionBtn} ${styles.mobileActionConfirm}`}
                          data-web-shell-history-delete-confirm
                          aria-describedby={textId}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            onDelete?.(entry.item.text);
                            setConfirmDeleteFor(null);
                            setMenuOpenFor(null);
                          }}
                        >
                          {t('editor.historyDeleteConfirm')}
                        </button>
                      </>
                    ) : (
                      <>
                        {canManageHistory && onTogglePin && (
                          <button
                            type="button"
                            className={styles.mobileActionBtn}
                            data-web-shell-history-pin
                            aria-pressed={isPinned}
                            aria-describedby={textId}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => {
                              onTogglePin(entry.item.text, !isPinned);
                              setConfirmDeleteFor(null);
                              setMenuOpenFor(null);
                            }}
                          >
                            {t(
                              isPinned
                                ? 'editor.historyUnpin'
                                : 'editor.historyPin',
                            )}
                          </button>
                        )}
                        {canManageHistory && onDelete && (
                          <button
                            type="button"
                            className={`${styles.mobileActionBtn} ${styles.mobileActionDelete}`}
                            data-web-shell-history-delete
                            aria-describedby={textId}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => setConfirmDeleteFor(entry.item.text)}
                          >
                            {t('editor.historyDelete')}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className={styles.searchEmpty}>{t('editor.noHistory')}</div>
      )}
      {!isMobile && (
        <div className={styles.searchHint}>{t('editor.searchHint')}</div>
      )}
    </div>
  );
}
