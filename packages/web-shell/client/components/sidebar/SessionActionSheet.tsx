import type { CSSProperties } from 'react';
import type {
  DaemonSessionGroupColor,
  DaemonSessionGroupPresetColor,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  CheckIcon,
  Columns2Icon,
  DownloadIcon,
  EyeIcon,
  FolderInputIcon,
  FolderSymlinkIcon,
  GitPullRequestIcon,
  PencilIcon,
  PinIcon,
  PlusIcon,
  RotateCwIcon,
  Trash2Icon,
  WrenchIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  SidebarActionSheet,
  type SidebarSheetAction,
} from '../../sidebar-core/SidebarActionSheet';
import {
  SessionDetailsContent,
  type SessionDetailsContentProps,
  type SessionDetailsParentInfo,
} from './SessionDetailsTooltip';
import type { SessionStackDetails } from './SessionTreeControls';
import styles from './WebShellSidebar.module.css';

export type SessionActionSheetItemId =
  | 'pin'
  | 'rename'
  | 'bindPr'
  | 'autofixOpen'
  | 'autofixResume'
  | 'autofixStart'
  | 'group'
  | 'move'
  | 'archive'
  | 'unarchive'
  | 'export'
  | 'split'
  | 'delete';

export interface SessionActionSheetItem
  extends Omit<SidebarSheetAction, 'icon' | 'opensSubpage'> {
  id: SessionActionSheetItemId;
  opensGroupSubpage?: boolean;
}

export interface SessionActionSheetGroupItem {
  id: string;
  name: string;
  color: DaemonSessionGroupColor;
}

export interface SessionActionSheetGroupPicker {
  loading: boolean;
  groups: readonly SessionActionSheetGroupItem[];
  colorOptions: readonly DaemonSessionGroupPresetColor[];
  selectedGroupId: string | null;
  selectedColor: DaemonSessionGroupPresetColor | null;
  onLoad: () => Promise<boolean>;
  onAssignGroup: (groupId: string | null) => void;
  onAssignColor: (color: DaemonSessionGroupPresetColor) => void;
  onCreateGroup: () => void;
}

export interface SessionActionSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  session: DaemonSessionSummary | null;
  label: string;
  time: string;
  completedUnread: boolean;
  statusLabel?: string;
  workspaceLabel?: string;
  parentSession?: SessionDetailsParentInfo;
  childSessionCount?: number;
  stack?: SessionStackDetails;
  readOnly?: boolean;
  onRefreshPr?: SessionDetailsContentProps['onRefreshPr'];
  showDetails: boolean;
  actions: readonly SessionActionSheetItem[];
  groupPicker?: SessionActionSheetGroupPicker;
  returnFocusEl?: HTMLElement | null;
}

function getGroupDotClass(color: DaemonSessionGroupColor): string | undefined {
  if (color.startsWith('#')) return styles.groupColorCustom;
  switch (color) {
    case 'red':
      return styles.groupColorRed;
    case 'orange':
      return styles.groupColorOrange;
    case 'yellow':
      return styles.groupColorYellow;
    case 'green':
      return styles.groupColorGreen;
    case 'blue':
      return styles.groupColorBlue;
    case 'purple':
      return styles.groupColorPurple;
    default:
      return undefined;
  }
}

function getGroupDotStyle(
  color: DaemonSessionGroupColor,
): CSSProperties | undefined {
  return color.startsWith('#') ? { backgroundColor: color } : undefined;
}

function ActionIcon({ id }: { id: SessionActionSheetItemId }) {
  switch (id) {
    case 'pin':
      return <PinIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'rename':
      return <PencilIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'bindPr':
      return (
        <GitPullRequestIcon className="size-4 shrink-0" aria-hidden="true" />
      );
    case 'autofixOpen':
      return <EyeIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'autofixResume':
      return <RotateCwIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'autofixStart':
      return <WrenchIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'group':
      return <FolderInputIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'move':
      return (
        <FolderSymlinkIcon className="size-4 shrink-0" aria-hidden="true" />
      );
    case 'archive':
      return <ArchiveIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'unarchive':
      return (
        <ArchiveRestoreIcon className="size-4 shrink-0" aria-hidden="true" />
      );
    case 'export':
      return <DownloadIcon className="size-4 shrink-0" aria-hidden="true" />;
    case 'split':
      return <Columns2Icon className="size-4 shrink-0" aria-hidden="true" />;
    case 'delete':
      return <Trash2Icon className="size-4 shrink-0" aria-hidden="true" />;
  }
}

export function SessionActionSheet({
  open,
  onOpenChange,
  session,
  label,
  time,
  completedUnread,
  statusLabel,
  workspaceLabel,
  parentSession,
  childSessionCount,
  stack,
  readOnly = false,
  onRefreshPr,
  showDetails,
  actions,
  groupPicker,
  returnFocusEl,
}: SessionActionSheetProps) {
  const { t } = useI18n();
  const ungroupedSelected =
    groupPicker !== undefined &&
    groupPicker.selectedGroupId === null &&
    groupPicker.selectedColor === null;

  return (
    <SidebarActionSheet
      open={open && session !== null}
      onOpenChange={onOpenChange}
      targetId={session?.sessionId}
      label={label}
      returnFocusEl={returnFocusEl}
      actions={actions.map(({ opensGroupSubpage, ...item }) => ({
        ...item,
        icon: <ActionIcon id={item.id} />,
        opensSubpage: opensGroupSubpage,
      }))}
      details={
        showDetails &&
        session && (
          <SessionDetailsContent
            session={session}
            label={label}
            time={time}
            completedUnread={completedUnread}
            statusLabel={statusLabel}
            workspaceLabel={workspaceLabel}
            parentSession={parentSession}
            childSessionCount={childSessionCount}
            stack={stack}
            readOnly={readOnly}
            onRefreshPr={onRefreshPr}
            variant="sheet"
            resetSignal={open}
            onActionTriggered={() => onOpenChange(false)}
          />
        )
      }
      subpage={
        groupPicker && {
          title: t('sidebar.sessionGroup'),
          loading: groupPicker.loading,
          onLoad: groupPicker.onLoad,
          render: (closeAndRun) => (
            <div
              className="flex flex-col gap-0.5"
              role="menu"
              aria-label={t('sidebar.sessionGroup')}
            >
              <button
                type="button"
                role="menuitemradio"
                aria-checked={ungroupedSelected}
                className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-popover-foreground transition-colors active:bg-accent"
                onClick={() => {
                  onOpenChange(false);
                  groupPicker.onAssignGroup(null);
                }}
              >
                <span className={styles.groupMenuEmptyDot} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {t('sidebar.groupUngrouped')}
                </span>
                {ungroupedSelected && (
                  <CheckIcon className="size-4 shrink-0" aria-hidden="true" />
                )}
              </button>
              {groupPicker.colorOptions.map((color) => {
                const selected = groupPicker.selectedColor === color;
                return (
                  <button
                    key={`color:${color}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-popover-foreground transition-colors active:bg-accent"
                    onClick={() => {
                      onOpenChange(false);
                      groupPicker.onAssignColor(color);
                    }}
                  >
                    <span
                      className={`${styles.groupMenuDot} ${getGroupDotClass(color) ?? ''}`}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {t(`sidebar.groupColor.${color}`)}
                    </span>
                    {selected && (
                      <CheckIcon
                        className="size-4 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
              {groupPicker.groups.map((group) => {
                const selected = groupPicker.selectedGroupId === group.id;
                return (
                  <button
                    key={group.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-popover-foreground transition-colors active:bg-accent"
                    onClick={() => {
                      onOpenChange(false);
                      groupPicker.onAssignGroup(group.id);
                    }}
                  >
                    <span
                      className={`${styles.groupMenuDot} ${getGroupDotClass(group.color) ?? ''}`}
                      style={getGroupDotStyle(group.color)}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {group.name}
                    </span>
                    {selected && (
                      <CheckIcon
                        className="size-4 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                  </button>
                );
              })}
              <div className="my-1 h-px bg-border" role="separator" />
              <button
                type="button"
                role="menuitem"
                className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm text-popover-foreground transition-colors active:bg-accent"
                onClick={() => closeAndRun(groupPicker.onCreateGroup)}
              >
                <PlusIcon className="size-4 shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">
                  {t('sidebar.groupCreate')}
                </span>
              </button>
            </div>
          ),
        }
      }
    />
  );
}
