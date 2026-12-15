/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { useI18n } from '../../i18n';
import { SIDEBAR_SESSION_EXPAND_STEP } from '../../constants/sessions';
import { ShowMoreButton } from '../../sidebar-core/ShowMoreButton';
import type { UseWorkspaceSessionPagesResult } from './use-workspace-session-pages';

export interface WorkspaceLoadMoreFooterProps {
  children?: ReactNode;
  pages: Pick<
    UseWorkspaceSessionPagesResult,
    'hasMore' | 'loadingMore' | 'loadMoreError' | 'loadMore'
  >;
  previewLimited?: boolean;
  rootCount?: number;
  visibleCount?: number;
  onExpandVisible?: Dispatch<SetStateAction<number>>;
  buttonClassName?: string;
  errorClassName?: string;
}

export function WorkspaceLoadMoreFooter({
  children,
  pages,
  previewLimited = false,
  rootCount = 0,
  visibleCount = 0,
  onExpandVisible,
  buttonClassName,
  errorClassName,
}: WorkspaceLoadMoreFooterProps) {
  const { t } = useI18n();
  let footer: ReactNode = null;
  if (previewLimited && onExpandVisible) {
    footer = (
      <ShowMoreButton
        label={t('sidebar.showMoreSessions', {
          count: Math.min(
            SIDEBAR_SESSION_EXPAND_STEP,
            rootCount - visibleCount,
          ),
        })}
        onClick={() =>
          onExpandVisible(
            (count) =>
              Math.max(count, visibleCount) + SIDEBAR_SESSION_EXPAND_STEP,
          )
        }
        className={buttonClassName}
      />
    );
  } else if (pages.hasMore || pages.loadMoreError) {
    footer = (
      <>
        {pages.loadMoreError && (
          <div className={errorClassName} role="status">
            {t('sidebar.loadMoreFailed')}
          </div>
        )}
        {pages.hasMore && (
          <ShowMoreButton
            label={
              pages.loadingMore
                ? t('sidebar.loadingMoreSessions')
                : t('sidebar.loadMoreSessions')
            }
            onClick={() => {
              const prevRoot = rootCount;
              const prevVisible = visibleCount;
              void pages.loadMore().then((result) => {
                if (result.addedTopLevel > 0) {
                  onExpandVisible?.((count) =>
                    Math.max(
                      count,
                      Math.max(prevRoot, prevVisible) +
                        SIDEBAR_SESSION_EXPAND_STEP,
                    ),
                  );
                }
              });
            }}
            disabled={pages.loadingMore}
            className={buttonClassName}
          />
        )}
      </>
    );
  }
  return (
    <>
      {children}
      {footer}
    </>
  );
}
