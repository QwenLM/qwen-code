import type { PointerEventHandler } from 'react';
import { ArchiveRestoreIcon } from 'lucide-react';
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

interface SideTaskArchiveMenuItemsProps {
  archivedSideTasks: readonly SideTaskListItem[];
  hasActiveSideTasks: boolean;
  loadFailed: boolean;
  retrying: boolean;
  onRetry?: () => void;
  onUnarchiveSideTasks?: (
    sideTasks: readonly SideTaskListItem[],
  ) => void | Promise<void>;
  onPointerEnter: PointerEventHandler;
  onPointerLeave: PointerEventHandler;
}

export function SideTaskArchiveMenuItems({
  archivedSideTasks,
  hasActiveSideTasks,
  loadFailed,
  retrying,
  onRetry,
  onUnarchiveSideTasks,
  onPointerEnter,
  onPointerLeave,
}: SideTaskArchiveMenuItemsProps) {
  const { t } = useI18n();
  return (
    <>
      {retrying && (
        <DropdownMenuItem disabled aria-busy="true">
          <span className={styles.sideTaskListTitle}>
            {t('common.loading')}
          </span>
        </DropdownMenuItem>
      )}
      {loadFailed && (
        <DropdownMenuItem
          onSelect={(event) => {
            event.preventDefault();
            onRetry?.();
          }}
        >
          <span className={styles.sideTaskListTitle}>
            {t('sidebar.loadFailed')}
          </span>
        </DropdownMenuItem>
      )}
      {onUnarchiveSideTasks && archivedSideTasks.length > 0 && (
        <>
          {hasActiveSideTasks && <DropdownMenuSeparator />}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <ArchiveRestoreIcon />
              <span className={styles.sideTaskListTitle}>
                {t('sidebar.archivedTitle')} ({archivedSideTasks.length})
              </span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent
              className="max-h-(--radix-dropdown-menu-content-available-height) overflow-x-hidden overflow-y-auto"
              onPointerEnter={onPointerEnter}
              onPointerLeave={onPointerLeave}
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
        </>
      )}
    </>
  );
}
