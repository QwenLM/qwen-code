/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import {
  BanIcon,
  CircleHelpIcon,
  FolderClosedIcon,
  FolderOpenIcon,
  Globe2Icon,
  HourglassIcon,
  LaptopIcon,
  ServerIcon,
  WifiOffIcon,
} from 'lucide-react';
import { cn } from '../../../lib/utils';
import sectionStyles from '../../sidebar/WorkspaceSection.module.css';
import badgeStyles from './PersonalWorkerWorkspaceBadge.module.css';
import { badgeVariants } from '../../ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../../ui/tooltip';
import {
  formatPersonalWorkerBadgeParts,
  formatPersonalWorkerCapacity,
  formatPersonalWorkerTooltip,
  type PersonalWorkerBadgeStatus,
  type PersonalWorkerNodeState,
  type PersonalWorkerWorkspaceMeta,
} from './personal-worker-workspace-meta';
import { useWorkerWorkspaceMessages } from './worker-workspace-messages';

export interface RemoteWorkerFolderIconProps
  extends React.HTMLAttributes<HTMLSpanElement> {
  readonly open?: boolean;
  /** Compact menu variant uses popover background behind the corner globe dot. */
  readonly surface?: 'sidebar' | 'popover';
}

export const RemoteWorkerFolderIcon = React.forwardRef<
  HTMLSpanElement,
  RemoteWorkerFolderIconProps
>(function RemoteWorkerFolderIcon(
  { open = false, surface = 'sidebar', className, ...rest },
  ref,
) {
  const FolderIcon = open ? FolderOpenIcon : FolderClosedIcon;
  if (surface === 'popover') {
    return (
      <span
        ref={ref}
        className={cn(
          'relative inline-flex size-3.5 shrink-0 items-center justify-center',
          className,
        )}
        data-testid="remote-workspace-folder-icon"
        {...rest}
      >
        <FolderIcon className="size-3.5" strokeWidth={1.4} aria-hidden="true" />
        <Globe2Icon
          className="absolute -end-0.5 -bottom-0.5 size-2 rounded-full bg-popover text-[var(--agent-blue-500)]"
          strokeWidth={2}
          aria-hidden="true"
        />
      </span>
    );
  }
  return (
    <span
      ref={ref}
      className={cn(sectionStyles.folderIconWrap, className)}
      data-testid="remote-worker-workspace-folder-icon"
      {...rest}
    >
      <FolderIcon
        size={14}
        strokeWidth={1.4}
        className={sectionStyles.folderIcon}
        aria-hidden="true"
      />
      <Globe2Icon
        className={sectionStyles.folderRemoteBadge}
        aria-hidden="true"
      />
    </span>
  );
});

const WORKER_STATUS_ICONS = {
  DRAINING: HourglassIcon,
  UNKNOWN: CircleHelpIcon,
  OFFLINE: WifiOffIcon,
  REVOKED: BanIcon,
} as const;

function WorkerBadgeStatus({
  status,
  compact,
}: {
  status: PersonalWorkerBadgeStatus;
  compact?: boolean;
}) {
  if (status.state === 'BUSY') {
    return <span className="shrink-0">{status.suffix}</span>;
  }
  const Icon = WORKER_STATUS_ICONS[status.state];
  return (
    <>
      <Icon
        className={cn('size-3 shrink-0', !compact && 'sm:hidden')}
        aria-hidden="true"
      />
      <span className={compact ? 'sr-only' : 'shrink-0 max-sm:sr-only'}>
        {status.suffix}
      </span>
    </>
  );
}

export interface WorkspaceExecutionPillProps
  extends React.HTMLAttributes<HTMLSpanElement> {
  readonly remote?: boolean;
  readonly status?: PersonalWorkerBadgeStatus;
  readonly compact?: boolean;
}

export const WorkspaceExecutionPill = React.forwardRef<
  HTMLSpanElement,
  WorkspaceExecutionPillProps
>(function WorkspaceExecutionPill(
  { remote = false, status, compact, className, children, ...rest },
  ref,
) {
  return (
    <span
      ref={ref}
      data-workspace-execution={remote ? 'remote-worker' : 'local'}
      className={cn(
        'max-w-[45%] shrink-0 truncate rounded-full px-1.5 py-0.5 text-xs leading-none',
        status && 'inline-flex items-center gap-1',
        status && !compact && 'sm:max-w-[60%]',
        status &&
          compact &&
          'max-w-[55%] gap-0.5 px-1 text-[length:var(--web-shell-text-2xs)]',
        remote
          ? 'border border-[var(--agent-blue-500)]/35 bg-[var(--agent-blue-500)]/10 text-foreground'
          : 'bg-muted text-muted-foreground',
        className,
      )}
      {...rest}
    >
      {status ? (
        <>
          <span className="min-w-0 truncate">{children}</span>
          <WorkerBadgeStatus status={status} compact={compact} />
        </>
      ) : (
        children
      )}
    </span>
  );
});

export function nodeStatusDotClass(
  state: PersonalWorkerNodeState | undefined,
): string {
  switch (state) {
    case 'ONLINE':
      return 'bg-emerald-500';
    case 'DRAINING':
      return 'bg-amber-500';
    case 'UNKNOWN':
      return 'bg-muted-foreground';
    case 'OFFLINE':
    case 'REVOKED':
      return 'bg-destructive';
    default:
      return 'bg-[var(--agent-blue-500)]';
  }
}

export interface PersonalWorkerWorkspaceBadgeProps
  extends React.HTMLAttributes<HTMLElement> {
  readonly workspaceLabel: string;
  readonly meta?: PersonalWorkerWorkspaceMeta;
  readonly cwdRelative?: string;
  /** Compact inline style for dense sidebar/dropdown rows vs header pill style. */
  readonly variant?: 'inline' | 'header';
  /** Render a Radix tooltip around the badge (uses a focusable button trigger for valid ARIA). */
  readonly withTooltip?: boolean;
  readonly 'data-testid'?: string;
}

export const PersonalWorkerWorkspaceBadge = React.forwardRef<
  HTMLElement,
  PersonalWorkerWorkspaceBadgeProps
>(function PersonalWorkerWorkspaceBadge(
  {
    workspaceLabel,
    meta,
    cwdRelative,
    variant = 'inline',
    withTooltip = false,
    className,
    'data-testid': testId,
    ...rest
  },
  ref,
) {
  const copy = useWorkerWorkspaceMessages();
  const isRemote = Boolean(meta);
  const badgeParts = meta
    ? formatPersonalWorkerBadgeParts(meta, copy)
    : undefined;
  const badgeText = badgeParts
    ? badgeParts.host + (badgeParts.status?.suffix ?? '')
    : copy.localBadge;
  const tooltipText = meta
    ? formatPersonalWorkerTooltip(workspaceLabel, meta, copy, cwdRelative)
    : copy.tooltipLocal(workspaceLabel);
  const capacityLabel = meta
    ? formatPersonalWorkerCapacity(meta, copy)
    : undefined;
  const ariaLabel = meta
    ? `${copy.ariaRemoteWorkspace(
        workspaceLabel,
        meta.nodeDisplayName ? badgeText : undefined,
      )}${capacityLabel ? `, ${capacityLabel}` : ''}`
    : copy.ariaLocalWorkspace(workspaceLabel);

  const InlineStatusIcon =
    badgeParts?.status && badgeParts.status.state !== 'BUSY'
      ? WORKER_STATUS_ICONS[badgeParts.status.state]
      : undefined;
  const badgeContent = (
    <>
      <span
        className={cn(
          'min-w-0 truncate',
          badgeParts?.status && badgeStyles.inlineStatusHost,
        )}
      >
        {badgeParts?.host ?? copy.localBadge}
      </span>
      {badgeParts?.status?.state === 'BUSY' ? (
        <span className={badgeStyles.inlineStatusText}>
          {badgeParts.status.suffix}
        </span>
      ) : InlineStatusIcon && badgeParts?.status ? (
        <>
          <InlineStatusIcon
            className={badgeStyles.inlineStatusIcon}
            aria-hidden="true"
          />
          <span
            className={cn(
              badgeStyles.inlineStatusText,
              badgeStyles.inlineStatusTextNonBusy,
            )}
          >
            {badgeParts.status.suffix}
          </span>
        </>
      ) : null}
    </>
  );

  const executionKind = isRemote ? 'remote-worker' : 'local';

  if (variant === 'header') {
    const badgeVariant = isRemote ? 'outline' : 'secondary';
    const isBusy = badgeParts?.status?.state === 'BUSY';
    const NonBusyIcon =
      badgeParts?.status && !isBusy
        ? WORKER_STATUS_ICONS[badgeParts.status.state]
        : undefined;
    const badgeClasses = cn(
      badgeVariants({ variant: badgeVariant }),
      'min-w-0 max-w-[116px] shrink gap-1.5 font-medium sm:max-w-[240px]',
      badgeStyles.headerBadge,
      isBusy && badgeStyles.headerBadgeBusy,
      isRemote &&
        'border-[var(--agent-blue-500)]/40 bg-[var(--agent-blue-500)]/10 text-foreground',
      className,
    );
    const badgeInner = (
      <>
        {isRemote ? (
          <>
            <ServerIcon
              className={cn(
                'size-3 text-[var(--agent-blue-500)]',
                badgeStyles.headerServerIcon,
              )}
              aria-hidden="true"
            />
            <span
              className={cn(
                'size-1.5 shrink-0 rounded-full',
                badgeStyles.headerDot,
                nodeStatusDotClass(meta?.nodeState),
              )}
              aria-hidden="true"
            />
          </>
        ) : (
          <LaptopIcon
            className="size-3 shrink-0 text-muted-foreground"
            aria-hidden="true"
          />
        )}
        <span className={badgeStyles.headerHost}>
          {badgeParts?.host ?? copy.localBadge}
        </span>
        {badgeParts?.status?.state === 'BUSY' ? (
          <span className={badgeStyles.headerStatusText}>
            {badgeParts.status.suffix}
          </span>
        ) : NonBusyIcon && badgeParts?.status ? (
          <>
            <NonBusyIcon
              className={badgeStyles.headerStatusIcon}
              aria-hidden="true"
            />
            <span className={badgeStyles.headerStatusTextNonBusy}>
              {badgeParts.status.suffix}
            </span>
          </>
        ) : null}
      </>
    );

    if (!withTooltip) {
      return (
        <span
          ref={ref as React.Ref<HTMLSpanElement>}
          role="status"
          data-slot="badge"
          data-variant={badgeVariant}
          className={badgeClasses}
          title={tooltipText}
          aria-label={ariaLabel}
          data-testid={testId}
          data-workspace-execution={executionKind}
          data-worker-node-id={meta?.nodeId}
          {...rest}
        >
          {badgeInner}
        </span>
      );
    }

    return (
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              ref={ref as React.Ref<HTMLButtonElement>}
              type="button"
              data-slot="badge"
              data-variant={badgeVariant}
              className={cn(badgeClasses, 'cursor-default')}
              aria-label={ariaLabel}
              data-testid={testId}
              data-workspace-execution={executionKind}
              data-worker-node-id={meta?.nodeId}
              {...(rest as React.ButtonHTMLAttributes<HTMLButtonElement>)}
            >
              {badgeInner}
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{tooltipText}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return (
    <span
      ref={ref as React.Ref<HTMLSpanElement>}
      className={cn(
        sectionStyles.badge,
        'inline-flex min-w-0 max-w-[48%] shrink-0 items-center gap-1 truncate',
        badgeParts?.status &&
          cn('max-w-full shrink', badgeStyles.inlineStatusBadge),
        isRemote &&
          'border border-[var(--agent-blue-500)]/35 bg-[var(--agent-blue-500)]/10 text-foreground',
        className,
      )}
      title={tooltipText}
      data-testid={testId}
      data-workspace-execution={executionKind}
      data-worker-node-id={meta?.nodeId}
      data-worker-status={badgeParts?.status?.state}
      {...rest}
    >
      {isRemote && (
        <span
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            nodeStatusDotClass(meta?.nodeState),
          )}
          aria-hidden="true"
        />
      )}
      {badgeContent}
    </span>
  );
});
