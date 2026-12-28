import type {
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  WEB_SHELL_SESSION_SOURCE_TYPE,
  isWebShellSessionSource,
} from '../constants/sessions.js';

interface ListingCacheEntry {
  invalidated: boolean;
  contentInvalidated: boolean;
  desiredRevision: number;
  acceptedRevision: number;
  snapshot: {
    page?: DaemonSessionListPage;
    stale: boolean;
    error?: Error;
  };
}

export type LandedCatalogEntry = ListingCacheEntry & {
  snapshot: ListingCacheEntry['snapshot'] & { page: DaemonSessionListPage };
};

const LISTING_OPTION_CHECKS: {
  [K in keyof DaemonSessionListPageOptions]: (
    value: DaemonSessionListPageOptions[K],
  ) => boolean;
} = {
  pageSize: () => true,
  sortBy: () => true,
  groupByParent: () => true,
  view: () => true,
  archiveState: (value) => value === undefined || value === 'active',
  group: (value) => value === undefined || typeof value === 'string',
  sourceType: (value) => value === undefined || typeof value === 'string',
  cursor: (value) => value === undefined,
  parentSessionId: (value) => value === undefined,
  sourceId: (value) => value === undefined,
  liveOnly: (value) => value !== true,
};

/** Rows in the daemon's `sourceType: 'default'` catalog. */
function isDefaultCatalogRow(session: DaemonSessionSummary): boolean {
  return (
    isWebShellSessionSource(session.sourceType) ||
    session.sourceType === 'qwen-live'
  );
}

export { isDefaultCatalogRow };

/**
 * Active listing heads (not archived sections, continuation slices, or
 * parent/source-id/live-only subsets). Unknown future options are refused so
 * a new server-side filter cannot silently narrow a listing page.
 */
export function isListingHeadOptions(
  options: DaemonSessionListPageOptions,
): boolean {
  for (const key of Object.keys(options)) {
    if (!Object.prototype.hasOwnProperty.call(LISTING_OPTION_CHECKS, key)) {
      return false;
    }
    const check =
      LISTING_OPTION_CHECKS[key as keyof typeof LISTING_OPTION_CHECKS];
    if (
      !(check as (value: unknown) => boolean)(
        (options as Record<string, unknown>)[key],
      )
    ) {
      return false;
    }
  }
  return true;
}

export function listingScopeTier(
  options: DaemonSessionListPageOptions,
): number {
  if (options.group !== undefined && options.group !== 'all') return 0;
  if (options.sourceType === WEB_SHELL_SESSION_SOURCE_TYPE) return 2;
  if (options.sourceType === undefined) return 1;
  return 0;
}

export function hasCleanLandedPage<T extends ListingCacheEntry>(
  entry: T,
): entry is T & { snapshot: T['snapshot'] & { page: DaemonSessionListPage } } {
  return (
    entry.snapshot.page !== undefined &&
    !entry.snapshot.page.liveMergeFailed &&
    entry.snapshot.error === undefined
  );
}

export function isFreshRevisionEntry(entry: ListingCacheEntry): boolean {
  return (
    !entry.invalidated &&
    !entry.snapshot.stale &&
    entry.acceptedRevision >= entry.desiredRevision
  );
}

/** Clean page that has not been superseded by a pending or failed fetch. */
export function isFreshLandedPage<T extends ListingCacheEntry>(
  entry: T,
): entry is T & { snapshot: T['snapshot'] & { page: DaemonSessionListPage } } {
  return hasCleanLandedPage(entry) && isFreshRevisionEntry(entry);
}

/**
 * Cached-row readers keep last-landed pages through background polls
 * (`stageWorkspaceRefresh` leaves skipped entries stale forever) and through
 * refresh errors (error-free pages rank ahead only at equal tier and size), but
 * never serve pages skipped since an explicit `invalidateWorkspace` or with
 * failed live merges.
 */
export function hasCachedListingPage<T extends ListingCacheEntry>(
  entry: T,
): entry is T & { snapshot: T['snapshot'] & { page: DaemonSessionListPage } } {
  return (
    entry.snapshot.page !== undefined &&
    !entry.snapshot.page.liveMergeFailed &&
    !entry.contentInvalidated
  );
}
