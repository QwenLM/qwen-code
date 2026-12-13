import type {
  DaemonSessionGroupColor,
  DaemonSessionGroupPresetColor,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { CheckIcon, PlusIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  SidebarActionSheet,
  type SidebarActionSheetSubpage,
  type SidebarSheetAction,
} from '../../sidebar-core/SidebarActionSheet';
import {
  ActionIcon,
  getGroupDotClass,
  getGroupDotStyle,
  sessionActionGroups,
} from './SessionActionMenuItems';
import {
  SessionDetailsContent,
  type SessionDetailsContentProps,
  type SessionDetailsParentInfo,
} from './SessionDetailsTooltip';
import styles from './WebShellSidebar.module.css';

export type SessionActionSheetItemId =
  | 'copyLink'
  | 'pin'
  | 'rename'
  | 'pullRequests'
  | 'bindPr'
  | 'autofixOpen'
  | 'autofixResume'
  | 'autofixStart'
  | 'group'
  | 'move'
  | 'details'
  | 'archive'
  | 'unarchive'
  | 'export'
  | 'split'
  | 'delete';

export interface SessionActionSheetItem
  extends Omit<SidebarSheetAction, 'icon' | 'opensSubpage'> {
  id: SessionActionSheetItemId;
  opensGroupSubpage?: boolean;
  subActions?: readonly SessionActionSheetItem[];
  trailingColor?: DaemonSessionGroupColor;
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
  readOnly?: boolean;
  onRefreshPr?: SessionDetailsContentProps['onRefreshPr'];
  showDetails: boolean;
  actions: readonly SessionActionSheetItem[];
  groupPicker?: SessionActionSheetGroupPicker;
  returnFocusEl?: HTMLElement | null;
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

  const pullRequestsItem = actions.find(
    (item) => item.id === 'pullRequests' && (item.subActions?.length ?? 0) > 0,
  );

  const toSheetAction = ({
    opensGroupSubpage,
    subActions,
    trailingColor,
    ...item
  }: SessionActionSheetItem): SidebarSheetAction => ({
    ...item,
    icon: <ActionIcon id={item.id} />,
    subpageId:
      item.subpageId ??
      (opensGroupSubpage
        ? 'group'
        : subActions && subActions.length > 0
          ? item.id
          : undefined),
    trailingIcon: trailingColor ? (
      <span
        className={`size-2 shrink-0 rounded-full ${getGroupDotClass(trailingColor) ?? ''}`}
        style={getGroupDotStyle(trailingColor)}
        data-web-shell-action-trailing-color={trailingColor}
        aria-hidden="true"
      />
    ) : undefined,
  });
  const actionGroups = sessionActionGroups(actions).map((group) =>
    group.map(toSheetAction),
  );

  const subpages: Record<string, SidebarActionSheetSubpage> = {};
  if (groupPicker) {
    subpages.group = {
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
                  <CheckIcon className="size-4 shrink-0" aria-hidden="true" />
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
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                {selected && (
                  <CheckIcon className="size-4 shrink-0" aria-hidden="true" />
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
    };
  }
  if (pullRequestsItem?.subActions?.length) {
    const prActions = pullRequestsItem.subActions.filter(
      (item) => item.id !== 'bindPr',
    );
    const bindActions = pullRequestsItem.subActions.filter(
      (item) => item.id === 'bindPr',
    );
    subpages.pullRequests = {
      title: pullRequestsItem.label,
      render: (closeAndRun) => {
        const renderSubButton = (subItem: SessionActionSheetItem) => {
          const reason = subItem.disabled
            ? (subItem.disabledTitle ?? t('sidebar.actionBusy'))
            : undefined;
          return (
            <button
              key={subItem.key ?? subItem.id}
              type="button"
              role="menuitem"
              disabled={subItem.disabled}
              title={reason}
              className={`flex min-h-12 w-full ${reason ? 'items-start' : 'items-center'} gap-3 rounded-lg px-3 py-2 text-left text-sm text-popover-foreground transition-colors active:bg-accent disabled:pointer-events-none disabled:opacity-50`}
              onClick={() => {
                if (subItem.disabled) return;
                if (subItem.opensDialog) {
                  closeAndRun(subItem.onSelect);
                  return;
                }
                onOpenChange(false);
                subItem.onSelect();
              }}
            >
              <span
                className={
                  reason
                    ? 'mt-0.5 inline-flex shrink-0'
                    : 'inline-flex shrink-0'
                }
              >
                <ActionIcon id={subItem.id} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block whitespace-normal leading-snug">
                  {subItem.label}
                </span>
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
            </button>
          );
        };
        return (
          <div
            className="flex flex-col gap-0.5"
            role="menu"
            aria-label={pullRequestsItem.label}
          >
            {prActions.map(renderSubButton)}
            {prActions.length > 0 && bindActions.length > 0 && (
              <div className="my-1 h-px bg-border" role="separator" />
            )}
            {bindActions.map(renderSubButton)}
          </div>
        );
      },
    };
  }

  return (
    <SidebarActionSheet
      open={open && session !== null}
      onOpenChange={onOpenChange}
      targetId={session?.sessionId}
      label={label}
      returnFocusEl={returnFocusEl}
      actions={actionGroups.flat()}
      actionGroups={actionGroups}
      disabledReasonFallback={t('sidebar.actionBusy')}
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
            readOnly={readOnly}
            onRefreshPr={onRefreshPr}
            variant="sheet"
            resetSignal={open}
            onActionTriggered={() => onOpenChange(false)}
          />
        )
      }
      subpages={Object.keys(subpages).length > 0 ? subpages : undefined}
    />
  );
}
