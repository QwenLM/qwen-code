import { ArchiveRestoreIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { DropdownMenuItem, DropdownMenuSeparator } from '../ui/dropdown-menu';
import type { SideTaskListItem } from './ArtifactPanel';
import { SideTaskSubMenu } from './SideTaskSubMenu';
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
          <SideTaskSubMenu
            trigger={
              <>
                <ArchiveRestoreIcon />
                <span className={styles.sideTaskListTitle}>
                  {t('sidebar.archivedTitle')} ({archivedSideTasks.length})
                </span>
              </>
            }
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
          </SideTaskSubMenu>
        </>
      )}
    </>
  );
}
