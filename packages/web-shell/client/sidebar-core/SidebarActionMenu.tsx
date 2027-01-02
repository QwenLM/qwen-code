/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Fragment,
  useEffect,
  useId,
  useRef,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { ChevronRightIcon } from 'lucide-react';
import {
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '../components/ui/dropdown-menu';
import {
  focusFirstShadowMenuItem,
  focusFirstSubmenuItem,
  handleShadowMenuKeyDown,
} from '../components/ui/shadow-menu';
import { cn } from '../lib/utils';
import type { SidebarSheetAction } from './SidebarActionSheet';

export const SIDEBAR_ACTION_MENU_PORTAL_STYLE: CSSProperties = {
  zIndex: 'calc(var(--web-shell-popover-z-index, 1000) + 1)',
};

export const SIDEBAR_ACTION_MENU_CONTENT_CLASS = 'w-auto min-w-32 max-w-80';

export interface SidebarActionMenuGroupObject {
  readonly key?: string;
  readonly header?: ReactNode;
  readonly items: readonly SidebarSheetAction[];
}

export type SidebarActionMenuGroup =
  | readonly SidebarSheetAction[]
  | SidebarActionMenuGroupObject;

function normalizeGroup(
  group: SidebarActionMenuGroup,
): SidebarActionMenuGroupObject {
  return Array.isArray(group)
    ? { items: group }
    : (group as SidebarActionMenuGroupObject);
}

function SidebarActionMenuItemContent({
  item,
  reason,
  descriptionId,
  hideSubChevron = false,
}: {
  item: SidebarSheetAction;
  reason?: string;
  descriptionId?: string;
  hideSubChevron?: boolean;
}) {
  const description = !reason ? item.description : undefined;
  const alignTop = Boolean(reason || description);
  const showChevron =
    !hideSubChevron &&
    !item.disabled &&
    (Boolean(item.hasSubmenu) ||
      Boolean(item.subActionGroups?.some((group) => group.length > 0)));

  return (
    <>
      {item.icon}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{item.label}</span>
        {reason && (
          <span
            className="mt-0.5 block whitespace-normal text-[11px] leading-snug text-popover-foreground/75"
            data-web-shell-action-disabled-reason
            aria-hidden="true"
          >
            {reason}
          </span>
        )}
        {description && (
          <span
            id={descriptionId}
            className="mt-0.5 block whitespace-normal text-xs leading-snug text-muted-foreground"
          >
            {description}
          </span>
        )}
      </span>
      {(item.trailingLabel || item.trailingIcon) && (
        <span
          className={`${alignTop ? 'mt-0.5 ' : ''}flex max-w-40 shrink-0 items-center gap-1.5 text-xs text-muted-foreground`}
        >
          {item.trailingIcon}
          {item.trailingLabel && (
            <span className="truncate">{item.trailingLabel}</span>
          )}
        </span>
      )}
      {showChevron && (
        <ChevronRightIcon
          className={`${alignTop ? 'mt-0.5 ' : ''}size-4 shrink-0 text-muted-foreground`}
          aria-hidden="true"
        />
      )}
    </>
  );
}

export function SidebarActionMenuContent({
  align = 'end',
  className,
  style,
  onFocus,
  onKeyDownCapture,
  ...props
}: ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      {...props}
      align={align}
      className={cn(SIDEBAR_ACTION_MENU_CONTENT_CLASS, className)}
      style={{ ...SIDEBAR_ACTION_MENU_PORTAL_STYLE, ...style }}
      // Shadow hosts need these; they are no-ops in the light DOM.
      onFocus={onFocus ?? focusFirstShadowMenuItem}
      onKeyDownCapture={onKeyDownCapture ?? handleShadowMenuKeyDown}
    />
  );
}

// Radix exposes no mount hook on SubContent and it does not forward refs, so a
// zero-size probe child is the only reliable "submenu mounted" signal.
function SubmenuFocusProbe() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const menu = ref.current?.closest<HTMLElement>('[role="menu"]');
    if (!menu) return;
    const raf = requestAnimationFrame(() => focusFirstSubmenuItem(menu));
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <span ref={ref} hidden aria-hidden="true" data-web-shell-submenu-probe="" />
  );
}

function SidebarActionSubContent({
  subContentProps,
  children,
  ...props
}: ComponentProps<typeof DropdownMenuSubContent> & {
  subContentProps?: ComponentProps<typeof DropdownMenuSubContent>;
}) {
  return (
    <DropdownMenuSubContent
      {...subContentProps}
      {...props}
      onFocus={subContentProps?.onFocus ?? focusFirstShadowMenuItem}
      onKeyDownCapture={
        subContentProps?.onKeyDownCapture ?? handleShadowMenuKeyDown
      }
    >
      <SubmenuFocusProbe />
      {children}
    </DropdownMenuSubContent>
  );
}

export function SidebarActionMenuItems({
  actionGroups,
  disabledReasonFallback,
  subContentStyle,
  subContentProps,
}: {
  actionGroups: readonly SidebarActionMenuGroup[];
  disabledReasonFallback?: string;
  subContentStyle?: CSSProperties;
  subContentProps?: Omit<
    ComponentProps<typeof DropdownMenuSubContent>,
    'children' | 'className' | 'style'
  >;
}) {
  const groups = actionGroups
    .map(normalizeGroup)
    .filter((group) => Boolean(group.header) || group.items.length > 0);
  const descriptionBaseId = useId();
  const descriptionId = (item: SidebarSheetAction) =>
    `${descriptionBaseId}-${item.key ?? item.id}`;

  const renderMenuItem = (item: SidebarSheetAction) => {
    const reason = item.disabled
      ? (item.disabledTitle ?? disabledReasonFallback)
      : undefined;
    const description = !reason ? item.description : undefined;
    const alignTop = Boolean(reason || description);
    return (
      <DropdownMenuItem
        key={item.key ?? item.id}
        variant={item.destructive ? 'destructive' : 'default'}
        className={
          alignTop ? 'items-start [&>svg:first-child]:mt-0.5' : undefined
        }
        disabled={item.disabled}
        title={reason}
        aria-label={description ? item.label : undefined}
        textValue={item.label}
        aria-describedby={
          !item.disabled && item.description ? descriptionId(item) : undefined
        }
        {...item.dataAttributes}
        onSelect={(event) => {
          if (item.onSelectAnchor) {
            item.onSelectAnchor(event.currentTarget as HTMLElement);
          } else {
            item.onSelect();
          }
        }}
      >
        <SidebarActionMenuItemContent
          item={item}
          reason={reason}
          descriptionId={descriptionId(item)}
        />
      </DropdownMenuItem>
    );
  };

  return (
    <>
      {groups.map((group, index) => (
        <Fragment
          key={group.key ?? group.items[0]?.key ?? group.items[0]?.id ?? index}
        >
          {index > 0 && <DropdownMenuSeparator />}
          <DropdownMenuGroup>
            {group.header && (
              <div className={group.items.length > 0 ? 'mb-1' : undefined}>
                {group.header}
              </div>
            )}
            {group.items.map((item) => {
              const subGroups = item.subActionGroups?.filter(
                (subGroup) => subGroup.length > 0,
              );
              if (subGroups && subGroups.length > 0 && !item.disabled) {
                return (
                  <DropdownMenuSub key={item.key ?? item.id}>
                    <DropdownMenuSubTrigger
                      className={
                        item.description
                          ? 'items-start [&>svg:first-child]:mt-0.5'
                          : undefined
                      }
                      aria-label={
                        item.description && !item.disabled
                          ? item.label
                          : undefined
                      }
                      textValue={item.label}
                      aria-describedby={
                        !item.disabled && item.description
                          ? descriptionId(item)
                          : undefined
                      }
                      {...item.dataAttributes}
                    >
                      <SidebarActionMenuItemContent
                        item={item}
                        descriptionId={descriptionId(item)}
                        hideSubChevron
                      />
                    </DropdownMenuSubTrigger>
                    <DropdownMenuPortal>
                      <SidebarActionSubContent
                        {...subContentProps}
                        className="min-w-56 max-w-80"
                        style={
                          subContentStyle ?? SIDEBAR_ACTION_MENU_PORTAL_STYLE
                        }
                      >
                        {subGroups.map((subGroup, subIndex) => (
                          <Fragment
                            key={
                              subGroup[0]?.key ?? subGroup[0]?.id ?? subIndex
                            }
                          >
                            {subIndex > 0 && <DropdownMenuSeparator />}
                            <DropdownMenuGroup>
                              {subGroup.map(renderMenuItem)}
                            </DropdownMenuGroup>
                          </Fragment>
                        ))}
                      </SidebarActionSubContent>
                    </DropdownMenuPortal>
                  </DropdownMenuSub>
                );
              }
              return renderMenuItem(item);
            })}
          </DropdownMenuGroup>
        </Fragment>
      ))}
    </>
  );
}
