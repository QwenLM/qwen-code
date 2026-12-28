/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { FunnelIcon, RefreshCwIcon, SearchIcon } from 'lucide-react';
import { useI18n, type WebShellLanguage } from '../../i18n';
import {
  DaemonResourcePills,
  type DaemonResourceInspectTarget,
} from '../sidebar/DaemonResourcePills';
import type { DaemonResourceHeadroom } from '../sidebar/daemon-resource-headroom';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import { Spinner } from '../ui/spinner';

function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

export interface OverviewDesktopToolbarProps {
  readonly searchQuery: string;
  readonly onSearchQueryChange: (value: string) => void;
  readonly showWorkspaceFilter: boolean;
  readonly workspaceOptions: readonly {
    readonly cwd: string;
    readonly label: string;
  }[];
  readonly workspaceFilterOpen: boolean;
  readonly onWorkspaceFilterOpenChange: (open: boolean) => void;
  readonly workspaceFilterLabel: string;
  readonly excludedWorkspaceCwds: ReadonlySet<string>;
  readonly onExcludedWorkspaceCwdsChange: Dispatch<SetStateAction<Set<string>>>;
  readonly resourceHeadroom?: DaemonResourceHeadroom;
  readonly language: WebShellLanguage;
  readonly onInspectDaemonResource?: (
    target: DaemonResourceInspectTarget,
  ) => void;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
  readonly viewSwitch?: ReactNode;
}

export function OverviewDesktopToolbar({
  searchQuery,
  onSearchQueryChange,
  showWorkspaceFilter,
  workspaceOptions,
  workspaceFilterOpen,
  onWorkspaceFilterOpenChange,
  workspaceFilterLabel,
  excludedWorkspaceCwds,
  onExcludedWorkspaceCwdsChange,
  resourceHeadroom,
  language,
  onInspectDaemonResource,
  refreshing,
  onRefresh,
  viewSwitch,
}: OverviewDesktopToolbarProps) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative w-full max-w-[300px]">
        <SearchIcon className="pointer-events-none absolute top-1/2 start-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={searchQuery}
          onChange={(event) => onSearchQueryChange(event.target.value)}
          placeholder={t('sessionsOverview.searchPlaceholder')}
          className="h-7 w-full ps-7 text-xs"
          aria-label={t('sessionsOverview.searchPlaceholder')}
        />
      </div>
      {showWorkspaceFilter && workspaceOptions.length > 1 && (
        <Popover
          open={workspaceFilterOpen}
          onOpenChange={onWorkspaceFilterOpenChange}
        >
          <PopoverTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cx(
                'cursor-pointer',
                workspaceOptions.some((option) =>
                  excludedWorkspaceCwds.has(option.cwd),
                ) && 'text-primary',
              )}
              aria-label={`${t('sessionsOverview.workspaceFilter')}: ${workspaceFilterLabel}`}
              title={t('sessionsOverview.workspaceFilter')}
            >
              <FunnelIcon />
              {workspaceFilterLabel}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            sideOffset={2}
            className="w-56 gap-1.5 p-2"
            role="dialog"
            aria-label={t('sessionsOverview.workspaceFilter')}
          >
            <Label
              htmlFor="session-overview-workspace-all"
              className="min-h-7 cursor-pointer gap-2 px-1.5 py-1 text-xs font-normal hover:bg-muted"
            >
              <Checkbox
                id="session-overview-workspace-all"
                checked={
                  workspaceOptions.every(
                    (option) => !excludedWorkspaceCwds.has(option.cwd),
                  ) ||
                  (workspaceOptions.some(
                    (option) => !excludedWorkspaceCwds.has(option.cwd),
                  ) &&
                    'indeterminate')
                }
                onCheckedChange={(checked) =>
                  onExcludedWorkspaceCwdsChange(
                    checked === true
                      ? new Set()
                      : new Set(workspaceOptions.map(({ cwd }) => cwd)),
                  )
                }
              />
              <span>{t('sessionsOverview.allWorkspaces')}</span>
            </Label>
            <div className="max-h-48 overflow-auto rounded-md border bg-muted/50 p-0.5">
              {workspaceOptions.map((option, index) => {
                const id = `session-overview-workspace-${index}`;
                return (
                  <Label
                    key={option.cwd}
                    htmlFor={id}
                    className="min-h-7 cursor-pointer gap-2 px-1.5 py-1 text-xs font-normal hover:bg-muted"
                  >
                    <Checkbox
                      id={id}
                      checked={!excludedWorkspaceCwds.has(option.cwd)}
                      onCheckedChange={(checked) => {
                        onExcludedWorkspaceCwdsChange((current) => {
                          const next = new Set(current);
                          if (checked === true) next.delete(option.cwd);
                          else next.add(option.cwd);
                          return next;
                        });
                      }}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {option.label}
                    </span>
                  </Label>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
      )}
      <div className="ms-auto flex flex-wrap items-center gap-2">
        {viewSwitch}
        {resourceHeadroom?.hasAny && onInspectDaemonResource && (
          <DaemonResourcePills
            headroom={resourceHeadroom}
            language={language}
            variant="toolbar"
            onInspect={onInspectDaemonResource}
          />
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={refreshing}
          onClick={onRefresh}
        >
          {refreshing ? (
            <Spinner data-icon="inline-start" />
          ) : (
            <RefreshCwIcon data-icon="inline-start" />
          )}
          {t('sessionsOverview.refresh')}
        </Button>
      </div>
    </div>
  );
}
