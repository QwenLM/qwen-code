import { ArchiveRestoreIcon } from 'lucide-react';
import { Fragment, useLayoutEffect, useRef } from 'react';
import { useI18n } from '../../i18n';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '../ui/dropdown-menu';
import type { SideTaskListItem } from './ArtifactPanel';
import styles from './ArtifactPanel.module.css';

export function SideTaskRetryMenuItem({
  error,
  retrying,
  disabled,
  retry,
}: {
  error?: string;
  retrying: boolean;
  disabled?: boolean;
  retry?: () => void;
}) {
  const { t } = useI18n();
  const action = retrying ? t('common.loading') : t('common.retry');
  const label = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const item = label.current?.closest('[role="menuitem"]');
    return () => {
      if (!item?.matches(':focus')) return;
      const menu = item.closest<HTMLElement>('[role="menu"]');
      // Focusing before removal makes Radix select the disappearing item again.
      queueMicrotask(() => {
        if (
          menu?.isConnected &&
          menu.getAttribute('data-state') !== 'closed' &&
          document.activeElement === document.body
        ) {
          menu.focus();
        }
      });
    };
  }, []);
  return (
    <DropdownMenuItem
      aria-busy={retrying}
      disabled={retrying || disabled}
      onSelect={(event) => {
        event.preventDefault();
        retry?.();
      }}
    >
      {error && (
        <span className={styles.sideTaskListTitle} title={error}>
          {error} ·{' '}
        </span>
      )}
      <span
        ref={label}
        aria-live="polite"
        className={error ? 'shrink-0' : styles.sideTaskListTitle}
      >
        {error || retrying ? action : t('sidebar.loadFailed')}
      </span>
    </DropdownMenuItem>
  );
}

interface SideTaskArchiveMenuItemsProps {
  archivedSideTasks: readonly SideTaskListItem[];
  hasActiveSideTasks: boolean;
  loadFailed: boolean;
  retrying: boolean;
  onRetry?: () => void;
  onUnarchiveSideTasks?: (
    sideTasks: readonly SideTaskListItem[],
  ) => void | Promise<void>;
  onMouseEnter: () => void;
  onMouseLeave: () => void;
}

export function SideTaskArchiveMenuItems({
  archivedSideTasks,
  hasActiveSideTasks,
  loadFailed,
  retrying,
  onRetry,
  onUnarchiveSideTasks,
  onMouseEnter,
  onMouseLeave,
}: SideTaskArchiveMenuItemsProps) {
  const { t } = useI18n();
  return (
    <>
      {(loadFailed || retrying) && (
        <SideTaskRetryMenuItem
          key="retry"
          retrying={retrying}
          retry={onRetry}
        />
      )}
      {onUnarchiveSideTasks && archivedSideTasks.length > 0 && (
        <Fragment key="archived">
          {hasActiveSideTasks && (
            <DropdownMenuSeparator key="active-separator" />
          )}
          <DropdownMenuSub key="submenu">
            <DropdownMenuSubTrigger>
              <ArchiveRestoreIcon />
              <span className={styles.sideTaskListTitle}>
                {t('sidebar.archivedTitle')} ({archivedSideTasks.length})
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent
              className="max-h-(--radix-dropdown-menu-content-available-height) overflow-x-hidden overflow-y-auto"
              onMouseEnter={onMouseEnter}
              onMouseLeave={onMouseLeave}
            >
              {archivedSideTasks.map((sideTask) => (
                <DropdownMenuItem
                  key={sideTask.sessionId}
                  onSelect={() => {
                    void onUnarchiveSideTasks([sideTask]);
                  }}
                >
                  <ArchiveRestoreIcon />
                  <span className={styles.sideTaskListTitle}>
                    {sideTask.title}
                  </span>
                  <span className={styles.sideTaskListTime}>
                    {t('sidebar.unarchive')}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </Fragment>
      )}
    </>
  );
}
