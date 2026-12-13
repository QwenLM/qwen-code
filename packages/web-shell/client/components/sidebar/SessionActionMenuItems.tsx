import { Fragment, type CSSProperties } from 'react';
import type { DaemonSessionGroupColor } from '@qwen-code/sdk/daemon';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronRightIcon,
  Columns2Icon,
  DownloadIcon,
  EyeIcon,
  FolderInputIcon,
  FolderSymlinkIcon,
  GitPullRequestIcon,
  LinkIcon,
  PencilIcon,
  PinIcon,
  RotateCwIcon,
  Trash2Icon,
  WrenchIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '../ui/dropdown-menu';
import type {
  SessionActionSheetItem,
  SessionActionSheetItemId,
} from './SessionActionSheet';
import styles from './WebShellSidebar.module.css';

export function getGroupDotClass(
  color: DaemonSessionGroupColor,
): string | undefined {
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

export function getGroupDotStyle(
  color: DaemonSessionGroupColor,
): CSSProperties | undefined {
  return color.startsWith('#') ? { backgroundColor: color } : undefined;
}

const icons = {
  copyLink: LinkIcon,
  split: Columns2Icon,
  rename: PencilIcon,
  pin: PinIcon,
  group: FolderInputIcon,
  move: FolderSymlinkIcon,
  bindPr: GitPullRequestIcon,
  autofixOpen: EyeIcon,
  autofixResume: RotateCwIcon,
  autofixStart: WrenchIcon,
  export: DownloadIcon,
  archive: ArchiveIcon,
  unarchive: ArchiveRestoreIcon,
  delete: Trash2Icon,
};

export function ActionIcon({ id }: { id: SessionActionSheetItemId }) {
  const Icon = icons[id];
  return <Icon className="size-4 shrink-0" aria-hidden="true" />;
}

const ACTION_GROUP_ORDER: Record<
  SessionActionSheetItemId,
  readonly [group: 0 | 1 | 2 | 3 | 4, order: number]
> = {
  copyLink: [0, 0],
  split: [0, 1],
  rename: [1, 0],
  pin: [1, 1],
  group: [1, 2],
  move: [1, 3],
  bindPr: [2, 0],
  autofixOpen: [2, 1],
  autofixResume: [2, 1],
  autofixStart: [2, 1],
  export: [3, 0],
  archive: [4, 0],
  unarchive: [4, 1],
  delete: [4, 2],
};

export function sessionActionGroups(
  actions: readonly SessionActionSheetItem[],
): SessionActionSheetItem[][] {
  const groups: SessionActionSheetItem[][] = [[], [], [], [], []];
  for (const action of actions) {
    groups[ACTION_GROUP_ORDER[action.id][0]].push(action);
  }
  return groups
    .filter((group) => group.length > 0)
    .map((group) =>
      group.sort(
        (a, b) => ACTION_GROUP_ORDER[a.id][1] - ACTION_GROUP_ORDER[b.id][1],
      ),
    );
}

export function SessionActionContent({
  item,
  reason,
}: {
  item: SessionActionSheetItem;
  reason?: string;
}) {
  return (
    <>
      <ActionIcon id={item.id} />
      <span className="min-w-0 flex-1">
        <span className="block truncate">{item.label}</span>
        {reason && (
          <span
            className="block whitespace-normal text-xs leading-snug text-muted-foreground"
            data-web-shell-action-disabled-reason
            aria-hidden="true"
          >
            {reason}
          </span>
        )}
      </span>
      {(item.trailingLabel || item.trailingColor) && (
        <span className="flex max-w-32 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
          {item.trailingColor && (
            <span
              className={`${styles.groupMenuDot} ${getGroupDotClass(item.trailingColor) ?? ''}`}
              style={getGroupDotStyle(item.trailingColor)}
              data-web-shell-action-trailing-color={item.trailingColor}
              aria-hidden="true"
            />
          )}
          {item.trailingLabel && (
            <span className="truncate">{item.trailingLabel}</span>
          )}
        </span>
      )}
      {item.id === 'group' && (
        <ChevronRightIcon
          className="size-4 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
      )}
    </>
  );
}

export function SessionActionMenuItems({
  actions,
  onGroup,
}: {
  actions: readonly SessionActionSheetItem[];
  onGroup: (anchor: HTMLElement) => void;
}) {
  const { t } = useI18n();
  return sessionActionGroups(actions).map((group, index) => (
    <Fragment key={group[0].key ?? group[0].id}>
      {index > 0 && <DropdownMenuSeparator />}
      <DropdownMenuGroup>
        {group.map((item) => {
          const reason = item.disabled
            ? (item.disabledTitle ?? t('sidebar.actionBusy'))
            : undefined;
          return (
            <DropdownMenuItem
              key={item.key ?? item.id}
              variant={item.destructive ? 'destructive' : 'default'}
              disabled={item.disabled}
              title={reason}
              textValue={item.label}
              onSelect={(event) => {
                if (item.id === 'group')
                  onGroup(event.currentTarget as HTMLElement);
                else item.onSelect();
              }}
            >
              <SessionActionContent item={item} reason={reason} />
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuGroup>
    </Fragment>
  ));
}
