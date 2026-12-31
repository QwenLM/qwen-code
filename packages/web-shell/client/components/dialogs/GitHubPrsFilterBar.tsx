/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AlertTriangleIcon,
  ArrowUpDownIcon,
  Loader2Icon,
  SearchIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  MAX_PR_SEARCH_LENGTH,
  isLocalOnlySearchQuery,
  nextPrListLimit,
  type GitHubPrQuickFilter,
  type GitHubPrSortOrder,
  type GitHubPrStateFilter,
  type PrQuickFilterCounts,
} from './github-prs-filter-model';
import styles from './GitHubPrsFilterBar.module.css';

export interface GitHubPrsFilterBarProps {
  searchInput: string;
  onSearchInputChange: (value: string) => void;
  onSearchSubmit: () => void;
  stateFilter: GitHubPrStateFilter;
  onStateFilterChange: (state: GitHubPrStateFilter) => void;
  quickFilter: GitHubPrQuickFilter;
  onQuickFilterChange: (filter: GitHubPrQuickFilter) => void;
  sortOrder: GitHubPrSortOrder;
  onSortOrderChange: (order: GitHubPrSortOrder) => void;
  counts?: PrQuickFilterCounts;
  truncated: boolean;
  loadedCount: number;
  limit: number;
  loading: boolean;
  onLoadMore: (nextLimit: number) => void;
}

const STATE_OPTIONS: readonly GitHubPrStateFilter[] = [
  'open',
  'merged',
  'closed',
];

const QUICK_FILTER_OPTIONS: readonly GitHubPrQuickFilter[] = [
  'all',
  'mine',
  'attention',
  'ready_to_merge',
  'draft',
  'watching',
];

export function GitHubPrsFilterBar({
  searchInput,
  onSearchInputChange,
  onSearchSubmit,
  stateFilter,
  onStateFilterChange,
  quickFilter,
  onQuickFilterChange,
  sortOrder,
  onSortOrderChange,
  counts,
  truncated,
  loadedCount,
  limit,
  loading,
  onLoadMore,
}: GitHubPrsFilterBarProps) {
  const { t } = useI18n();
  const nextLimit = nextPrListLimit(limit);
  const localOnlyHint = isLocalOnlySearchQuery(searchInput);

  const chipCount = (filter: GitHubPrQuickFilter): number | null => {
    if (!counts) return null;
    switch (filter) {
      case 'all':
        return counts.all;
      case 'attention':
        return counts.attention;
      case 'ready_to_merge':
        return counts.readyToMerge;
      case 'draft':
        return counts.draft;
      case 'watching':
        return counts.watching;
      case 'mine':
      default:
        return null;
    }
  };

  return (
    <div className={styles.bar}>
      <div className={styles.topRow}>
        <div className={styles.searchBox}>
          <SearchIcon size={13} className={styles.searchIcon} />
          <input
            type="search"
            data-testid="github-prs-search"
            className={styles.searchInput}
            placeholder={t('workspacePrsS2.searchPlaceholder')}
            aria-label={t('workspacePrsS2.searchAriaLabel')}
            maxLength={MAX_PR_SEARCH_LENGTH}
            value={searchInput}
            onChange={(event) => onSearchInputChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                onSearchSubmit();
              }
            }}
          />
          {searchInput && (
            <button
              type="button"
              className={styles.clearBtn}
              aria-label={t('workspacePrsS2.clearSearch')}
              onClick={() => onSearchInputChange('')}
            >
              <XIcon size={12} />
            </button>
          )}
        </div>

        <div
          className={styles.segmented}
          role="group"
          aria-label={t('workspacePrsS2.stateGroupLabel')}
        >
          {STATE_OPTIONS.map((state) => {
            const active = stateFilter === state;
            return (
              <button
                key={state}
                type="button"
                data-testid={`github-prs-state-${state}`}
                aria-pressed={active}
                className={`${styles.segmentBtn}${active ? ` ${styles.segmentBtnActive}` : ''}`}
                onClick={() => onStateFilterChange(state)}
              >
                {t(`workspacePrsS2.state.${state}`)}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          data-testid="github-prs-sort-toggle"
          className={`${styles.sortBtn}${sortOrder === 'attentionFirst' ? ` ${styles.sortBtnActive}` : ''}`}
          aria-label={t('workspacePrsS2.sortLabel')}
          aria-pressed={sortOrder === 'attentionFirst'}
          onClick={() =>
            onSortOrderChange(
              sortOrder === 'attentionFirst' ? 'updated' : 'attentionFirst',
            )
          }
        >
          <ArrowUpDownIcon size={12} />
          <span>
            {sortOrder === 'attentionFirst'
              ? t('workspacePrsS2.sort.attentionFirst')
              : t('workspacePrsS2.sort.updated')}
          </span>
        </button>
      </div>

      {localOnlyHint && (
        <div className={styles.searchHint}>
          {t('workspacePrsS2.searchLocalOnlyHint')}
        </div>
      )}

      <div
        className={styles.chipsRow}
        role="group"
        aria-label={t('workspacePrsS2.filterGroupLabel')}
      >
        {QUICK_FILTER_OPTIONS.map((filter) => {
          if (
            (filter === 'draft' || filter === 'ready_to_merge') &&
            stateFilter !== 'open'
          ) {
            return null;
          }
          const active = quickFilter === filter;
          const count = chipCount(filter);
          return (
            <button
              key={filter}
              type="button"
              data-testid={`github-prs-filter-${filter}`}
              aria-pressed={active}
              className={`${styles.chip}${active ? ` ${styles.chipActive}` : ''}`}
              onClick={() => onQuickFilterChange(filter)}
            >
              <span>{t(`workspacePrsS2.filter.${filter}`)}</span>
              {count !== null && (
                <span className={styles.chipCount}>{count}</span>
              )}
            </button>
          );
        })}
      </div>

      {truncated && (
        <div
          className={styles.truncatedBanner}
          data-testid="github-prs-truncated-banner"
          role="status"
        >
          <span className={styles.truncatedText}>
            <AlertTriangleIcon size={13} className={styles.truncatedIcon} />
            <span>
              {nextLimit !== null
                ? t('workspacePrsS2.truncatedNotice', { count: loadedCount })
                : t('workspacePrsS2.truncatedAtCap', { count: loadedCount })}
            </span>
          </span>
          {nextLimit !== null && (
            <button
              type="button"
              data-testid="github-prs-load-more"
              className={styles.loadMoreBtn}
              disabled={loading}
              onClick={() => onLoadMore(nextLimit)}
            >
              {loading && <Loader2Icon size={12} className={styles.spin} />}
              {loading
                ? t('workspacePrsS2.loadingMore')
                : t('workspacePrsS2.loadMore', { limit: nextLimit })}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
