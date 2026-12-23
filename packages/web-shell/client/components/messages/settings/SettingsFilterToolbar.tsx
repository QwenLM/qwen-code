/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { SearchIcon, XIcon } from 'lucide-react';
import { useI18n } from '../../../i18n';
import { isItemVisible, type WebShellSettingsOptions } from '../../../settings';
import { CareModeQuickToggle } from '../../../care-mode';
import { Badge } from '../../ui/badge';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';
import { TabsList, TabsTrigger } from '../../ui/tabs';
import { UnsavedIndicatorDot } from '../ModelPreferencesSection';
import type { Scope } from './settings-formatting';

export interface SettingsFilterToolbarProps {
  showScopeTabs: boolean;
  scope: Scope;
  workspaceControl?: ReactNode;
  modelDirtyCounts?: { user: number; workspace: number };
  restartPending: boolean;
  pendingRestartLabels: string[];
  selectedLanguage: string;
  showFilterToolbar: boolean;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  modifiedOnly: boolean;
  onToggleModifiedOnly: () => void;
  modifiedCount: number;
  presentation?: WebShellSettingsOptions;
}

export function SettingsFilterToolbar({
  showScopeTabs,
  scope,
  workspaceControl,
  modelDirtyCounts,
  restartPending,
  pendingRestartLabels,
  selectedLanguage,
  showFilterToolbar,
  searchQuery,
  onSearchQueryChange,
  modifiedOnly,
  onToggleModifiedOnly,
  modifiedCount,
  presentation,
}: SettingsFilterToolbarProps) {
  const { t } = useI18n();
  const restartNotice = restartPending ? (
    <div
      className="flex flex-wrap items-center gap-1.5"
      data-restart-pending-items={pendingRestartLabels.join(', ')}
    >
      <Badge variant="secondary">{t('settings.requiresRestart')}</Badge>
      {pendingRestartLabels.length > 0 && (
        <span className="text-xs text-muted-foreground">
          {t('settings.requiresRestartItems', {
            items: pendingRestartLabels.join(
              selectedLanguage.startsWith('zh') ? '、' : ', ',
            ),
          })}
        </span>
      )}
    </div>
  ) : null;
  return (
    <>
      {restartPending && !showScopeTabs && (
        <div className="border-b border-border px-3 py-2 max-md:py-1.5">
          {restartNotice}
        </div>
      )}
      {showScopeTabs && (
        <div className="flex flex-col gap-2 border-b border-border px-3 py-2 max-md:gap-y-1.5 max-md:py-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 max-md:gap-x-2 max-md:gap-y-1.5">
            <div className="flex flex-wrap items-center gap-3 max-md:contents">
              <TabsList className="shrink-0 p-0">
                <TabsTrigger
                  value="workspace"
                  className="max-md:px-2.5 max-md:text-xs"
                >
                  {t('settings.scope.workspace')}
                  {(modelDirtyCounts?.workspace ?? 0) > 0 && (
                    <UnsavedIndicatorDot indicator="scope-workspace" />
                  )}
                </TabsTrigger>
                <TabsTrigger
                  value="user"
                  className="max-md:px-2.5 max-md:text-xs"
                >
                  {t('settings.scope.user')}
                  {(modelDirtyCounts?.user ?? 0) > 0 && (
                    <UnsavedIndicatorDot indicator="scope-user" />
                  )}
                </TabsTrigger>
              </TabsList>
              <span className="text-xs text-muted-foreground max-md:order-last max-md:basis-full">
                {t(
                  scope === 'workspace'
                    ? 'settings.scope.workspaceFileHint'
                    : 'settings.scope.userFileHint',
                )}
              </span>
            </div>
            {((scope === 'workspace' && workspaceControl) ||
              restartPending) && (
              <div className="flex min-w-0 flex-1 items-center justify-end gap-2 max-md:min-w-[120px]">
                {scope === 'workspace' ? workspaceControl : null}
                {restartNotice}
              </div>
            )}
          </div>
          {showFilterToolbar && (
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] max-w-sm flex-1">
                <SearchIcon
                  className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  type="text"
                  role="searchbox"
                  value={searchQuery}
                  placeholder={t('settings.search.placeholder')}
                  aria-label={t('settings.search.ariaLabel')}
                  className="h-8 ps-8 pe-8 text-sm"
                  onChange={(event) => onSearchQueryChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape' && searchQuery) {
                      event.preventDefault();
                      event.stopPropagation();
                      event.nativeEvent.stopPropagation();
                      onSearchQueryChange('');
                    }
                  }}
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label={t('settings.search.clear')}
                    className="absolute end-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:text-foreground"
                    onClick={() => onSearchQueryChange('')}
                  >
                    <XIcon className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>
              <Button
                type="button"
                variant={modifiedOnly ? 'secondary' : 'outline'}
                size="sm"
                aria-pressed={modifiedOnly}
                data-filter-modified-only=""
                className="h-8 gap-1.5"
                onClick={onToggleModifiedOnly}
              >
                <span>{t('settings.filter.modifiedOnly')}</span>
                <span className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                  {modifiedCount}
                </span>
              </Button>
              {isItemVisible('builtin:care-mode', presentation) && (
                <CareModeQuickToggle />
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
