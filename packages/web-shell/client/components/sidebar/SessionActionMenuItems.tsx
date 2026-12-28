import { Fragment, type CSSProperties } from 'react';
import type { DaemonSessionGroupColor } from '@qwen-code/sdk/daemon';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronRightIcon,
  Columns2Icon,
  DownloadIcon,
  EyeIcon,
  FileArchiveIcon,
  FolderInputIcon,
  FolderSymlinkIcon,
  GitForkIcon,
  GitPullRequestIcon,
  InfoIcon,
  LinkIcon,
  PencilIcon,
  PinIcon,
  RotateCwIcon,
  SendIcon,
  SplitIcon,
  Trash2Icon,
  WrenchIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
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

export function GroupColorDot({ color }: { color: DaemonSessionGroupColor }) {
  return (
    <span
      className={`size-2 shrink-0 rounded-full ${getGroupDotClass(color) ?? ''}`}
      style={getGroupDotStyle(color)}
      data-web-shell-action-trailing-color={color}
      aria-hidden="true"
    />
  );
}

export function splitBindPrSubActions(
  subActions: readonly SessionActionSheetItem[],
): {
  primary: SessionActionSheetItem[];
  bind: SessionActionSheetItem[];
} {
  return {
    primary: subActions.filter((sub) => sub.id !== 'bindPr'),
    bind: subActions.filter((sub) => sub.id === 'bindPr'),
  };
}

const icons = {
  copyLink: LinkIcon,
  split: Columns2Icon,
  branch: SplitIcon,
  forkToManaged: GitForkIcon,
  rename: PencilIcon,
  pin: PinIcon,
  group: FolderInputIcon,
  move: FolderSymlinkIcon,
  transfer: SendIcon,
  bundle: FileArchiveIcon,
  pullRequests: GitPullRequestIcon,
  bindPr: GitPullRequestIcon,
  autofixOpen: EyeIcon,
  autofixResume: RotateCwIcon,
  autofixStart: WrenchIcon,
  details: InfoIcon,
  export: DownloadIcon,
  archive: ArchiveIcon,
  unarchive: ArchiveRestoreIcon,
  delete: Trash2Icon,
};

export function ActionIcon({
  id,
  className,
}: {
  id: SessionActionSheetItemId;
  className?: string;
}) {
  const Icon = icons[id];
  return (
    <Icon
      className={className ? `size-4 shrink-0 ${className}` : 'size-4 shrink-0'}
      aria-hidden="true"
    />
  );
}

const ACTION_GROUP_ORDER: Record<
  SessionActionSheetItemId,
  readonly [group: 0 | 1 | 2 | 3 | 4, order: number]
> = {
  copyLink: [0, 0],
  split: [0, 1],
  branch: [0, 2],
  forkToManaged: [0, 3],
  rename: [1, 0],
  pin: [1, 1],
  group: [1, 2],
  move: [1, 3],
  transfer: [1, 4],
  pullRequests: [2, 0],
  bindPr: [2, 0],
  autofixOpen: [2, 1],
  autofixResume: [2, 1],
  autofixStart: [2, 1],
  details: [3, 0],
  export: [3, 1],
  bundle: [3, 2],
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
  hideSubChevron = false,
  labelClassName = 'block truncate',
}: {
  item: SessionActionSheetItem;
  reason?: string;
  hideSubChevron?: boolean;
  labelClassName?: string;
}) {
  const showChevron =
    !hideSubChevron &&
    (item.id === 'group' || (item.subActions?.length ?? 0) > 0);
  return (
    <>
      <ActionIcon id={item.id} className={reason ? 'mt-0.5' : undefined} />
      <span className="min-w-0 flex-1">
        <span className={labelClassName}>{item.label}</span>
        {reason && (
          <span
            className="mt-0.5 block whitespace-normal text-[11px] leading-snug text-popover-foreground/75"
            data-web-shell-action-disabled-reason
            aria-hidden="true"
          >
            {reason}
          </span>
        )}
      </span>
      {(item.trailingLabel || item.trailingColor) && (
        <span
          className={`${reason ? 'mt-0.5 ' : ''}flex max-w-40 shrink-0 items-center gap-1.5 text-xs text-muted-foreground`}
        >
          {item.trailingColor && <GroupColorDot color={item.trailingColor} />}
          {item.trailingLabel && (
            <span className="truncate">{item.trailingLabel}</span>
          )}
        </span>
      )}
      {showChevron && (
        <ChevronRightIcon
          className={`${reason ? 'mt-0.5 ' : ''}size-4 shrink-0 text-muted-foreground`}
          aria-hidden="true"
        />
      )}
    </>
  );
}

export function SessionActionMenuItems({
  actions,
  onGroup,
  subContentStyle,
}: {
  actions: readonly SessionActionSheetItem[];
  onGroup: (anchor: HTMLElement) => void;
  subContentStyle?: CSSProperties;
}) {
  const { t } = useI18n();
  const renderMenuItem = (item: SessionActionSheetItem) => {
    const reason = item.disabled
      ? (item.disabledTitle ?? t('sidebar.actionBusy'))
      : undefined;
    return (
      <DropdownMenuItem
        key={item.key ?? item.id}
        variant={item.destructive ? 'destructive' : 'default'}
        className={reason ? 'items-start' : undefined}
        disabled={item.disabled}
        title={reason}
        textValue={item.label}
        onSelect={(event) => {
          if (item.id === 'group') onGroup(event.currentTarget as HTMLElement);
          else item.onSelect();
        }}
      >
        <SessionActionContent item={item} reason={reason} />
      </DropdownMenuItem>
    );
  };
  return sessionActionGroups(actions).map((group, index) => (
    <Fragment key={group[0].key ?? group[0].id}>
      {index > 0 && <DropdownMenuSeparator />}
      <DropdownMenuGroup>
        {group.map((item) => {
          if (item.subActions && item.subActions.length > 0 && !item.disabled) {
            const { primary: primarySubActions, bind: bindSubActions } =
              splitBindPrSubActions(item.subActions);
            return (
              <DropdownMenuSub key={item.key ?? item.id}>
                <DropdownMenuSubTrigger textValue={item.label}>
                  <SessionActionContent item={item} hideSubChevron />
                </DropdownMenuSubTrigger>
                <DropdownMenuPortal>
                  <DropdownMenuSubContent
                    className="min-w-56 max-w-80"
                    style={subContentStyle}
                  >
                    {primarySubActions.length > 0 && (
                      <DropdownMenuGroup>
                        {primarySubActions.map(renderMenuItem)}
                      </DropdownMenuGroup>
                    )}
                    {primarySubActions.length > 0 &&
                      bindSubActions.length > 0 && <DropdownMenuSeparator />}
                    {bindSubActions.length > 0 && (
                      <DropdownMenuGroup>
                        {bindSubActions.map(renderMenuItem)}
                      </DropdownMenuGroup>
                    )}
                  </DropdownMenuSubContent>
                </DropdownMenuPortal>
              </DropdownMenuSub>
            );
          }
          return renderMenuItem(item);
        })}
      </DropdownMenuGroup>
    </Fragment>
  ));
}
