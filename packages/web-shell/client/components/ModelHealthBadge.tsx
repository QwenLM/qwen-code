/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  forwardRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { ChevronDownIcon, SearchIcon } from 'lucide-react';
import { Input } from './ui/input';
import {
  formatModelHealthCompact,
  formatModelHealthMetric,
  formatModelHealthTooltip,
  isBaselineOnlyModelHealth,
  sortModelsByHealthFlat,
  type ModelPickerSortMode,
  type WebShellModelRouteHealth,
  type WebShellModelRouteHealthStatus,
} from './model-health';
import { getModelHealthMessages } from './model-health-messages';
import styles from './ChatEditor.module.css';

export function useModelHealthPickerState<
  T extends {
    id: string;
    disabled?: boolean;
    description?: string;
    section?: string;
    flat?: boolean;
  },
>(
  items: readonly T[],
  filteredItems: readonly T[],
  modelHealthById: ReadonlyMap<string, WebShellModelRouteHealth> | undefined,
  language: string,
  hoverEnabled: boolean,
) {
  const [sortMode, setSortMode] = useState<ModelPickerSortMode>('default');
  const hasModelHealth = Boolean(
    modelHealthById?.size &&
      items.some((item) => !item.disabled && modelHealthById.has(item.id)),
  );
  const visibleItems =
    hasModelHealth && sortMode === 'health'
      ? sortModelsByHealthFlat(filteredItems, modelHealthById)
      : filteredItems;
  const toggleSortMode = () =>
    setSortMode((prev) => (prev === 'default' ? 'health' : 'default'));
  const hoverItems =
    hoverEnabled && hasModelHealth
      ? visibleItems.map((item) => {
          const health = modelHealthById?.get(item.id);
          if (!health || item.disabled) return item;
          return {
            ...item,
            description: [
              item.description,
              formatModelHealthTooltip(health, language),
            ]
              .filter(Boolean)
              .join('\n'),
          };
        })
      : visibleItems;
  return {
    sortMode: hasModelHealth ? sortMode : ('default' as const),
    hasModelHealth,
    visibleItems,
    hoverItems,
    toggleSortMode,
  };
}

export function ModelPickerHeaderBar({
  searchable,
  searchInputRef,
  searchQuery,
  searchPlaceholder,
  touchSearchField,
  onSearchChange,
  hasModelHealth,
  sortMode,
  touchSizing,
  language,
  onToggleSort,
}: {
  searchable: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  searchPlaceholder: string;
  touchSearchField: boolean;
  onSearchChange: (value: string) => void;
  hasModelHealth: boolean;
  sortMode: ModelPickerSortMode;
  touchSizing: boolean;
  language: string;
  onToggleSort: () => void;
}) {
  const sortBtn = hasModelHealth && (
    <ModelHealthSortButton
      sortMode={sortMode}
      touchSizing={touchSizing}
      language={language}
      onToggle={onToggleSort}
    />
  );
  if (searchable) {
    return (
      <div className={styles.dropdownSearchRow}>
        <div className={styles.dropdownSearch}>
          <SearchIcon aria-hidden="true" size={15} />
          <Input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            aria-label={searchPlaceholder}
            placeholder={searchPlaceholder}
            autoComplete="off"
            className={
              touchSearchField
                ? 'ps-8 h-11 min-h-11 text-base md:text-base'
                : 'ps-8 focus-visible:ring-1'
            }
            autoCapitalize={touchSearchField ? 'off' : undefined}
            autoCorrect={touchSearchField ? 'off' : undefined}
            spellCheck={touchSearchField ? false : undefined}
            enterKeyHint={touchSearchField ? 'search' : undefined}
            onChange={(event) => onSearchChange(event.target.value)}
          />
        </div>
        {sortBtn}
      </div>
    );
  }
  return sortBtn ? (
    <div className={styles.modelHealthSortBar}>{sortBtn}</div>
  ) : null;
}

function healthDotToneClass(status: WebShellModelRouteHealthStatus): string {
  if (status === 'healthy') return styles.modelHealthDotHealthy;
  if (status === 'degraded') return styles.modelHealthDotDegraded;
  if (status === 'unhealthy') return styles.modelHealthDotUnhealthy;
  return '';
}

export function isAlertingModelHealth(
  health: WebShellModelRouteHealth | undefined,
): health is WebShellModelRouteHealth {
  return (
    health !== undefined &&
    (health.status === 'degraded' || health.status === 'unhealthy')
  );
}

export function buildModelRowTitle(
  label: string,
  health: WebShellModelRouteHealth | undefined,
  language: string,
): string {
  if (!health) return label;
  return `${label}\n${formatModelHealthTooltip(health, language)}`;
}

export function buildModelTriggerTooltip(
  label: string,
  health: WebShellModelRouteHealth | undefined,
  language: string,
  pendingNotice?: string,
): string {
  const base = pendingNotice ? `${label} · ${pendingNotice}` : label;
  if (!isAlertingModelHealth(health)) return base;
  return `${base} · ${formatModelHealthCompact(health, language)}`;
}

export function buildModelTriggerTitle(
  label: string,
  health: WebShellModelRouteHealth | undefined,
  language: string,
): string {
  if (!isAlertingModelHealth(health)) return label;
  return `${label}\n${formatModelHealthTooltip(health, language)}`;
}

export function ModelHealthMetaRow({
  health,
  language,
}: {
  health: WebShellModelRouteHealth;
  language: string;
}) {
  const summary = formatModelHealthMetric(health, language);
  if (!summary) return null;
  const baselineOnly = isBaselineOnlyModelHealth(health);
  return (
    <span
      className={`${styles.modelHealthMeta} ${
        baselineOnly ? styles.modelHealthMetaBaseline : ''
      }`}
      data-web-shell-model-health-meta=""
      data-web-shell-model-health-status={health.status}
      data-web-shell-model-health-source={health.source}
      data-web-shell-model-health-baseline={baselineOnly ? 'true' : undefined}
    >
      <span
        className={`${styles.modelHealthDot} ${
          baselineOnly
            ? styles.modelHealthDotBaseline
            : healthDotToneClass(health.status)
        }`}
        aria-hidden="true"
      />
      <span className={styles.modelHealthMetaText}>{summary}</span>
    </span>
  );
}

export function ModelTriggerHealthDot({
  health,
}: {
  health: WebShellModelRouteHealth | undefined;
}) {
  if (!isAlertingModelHealth(health)) return null;
  return (
    <span
      className={`${styles.modelTriggerHealthDot} ${healthDotToneClass(health.status)}`}
      data-web-shell-model-trigger-health={health.status}
      aria-hidden="true"
    />
  );
}

export const ModelTriggerButton = forwardRef<
  HTMLButtonElement,
  Omit<ComponentPropsWithoutRef<'button'>, 'children' | 'title'> & {
    ariaLabel: string;
    chipLabel: string;
    displayText: string;
    pendingLabel?: string;
    pendingNotice?: string;
    showModelLabel: boolean;
    icon: ReactNode;
    health: WebShellModelRouteHealth | undefined;
    language: string;
    policyHint?: string;
  }
>(function ModelTriggerButton(
  {
    ariaLabel,
    chipLabel,
    displayText,
    pendingLabel,
    pendingNotice,
    showModelLabel,
    icon,
    health,
    language,
    policyHint,
    ...rest
  },
  ref,
) {
  const fullAria = pendingNotice
    ? `${ariaLabel} · ${pendingNotice}`
    : ariaLabel;
  const fullChip = pendingNotice
    ? `${chipLabel} · ${pendingNotice}`
    : chipLabel;
  const baseTitle = buildModelTriggerTitle(fullChip, health, language);
  const title = policyHint ? `${baseTitle}\n${policyHint}` : baseTitle;
  return (
    <button
      ref={ref}
      {...rest}
      data-web-shell-model-button
      data-web-shell-toolbar-popover-trigger
      data-web-shell-model-pending-trigger={pendingLabel ? '' : undefined}
      aria-label={fullAria}
      title={title}
    >
      <span className={styles.toolBtnModelIcon}>{icon}</span>
      <ModelTriggerHealthDot health={health} />
      {!showModelLabel && pendingLabel && (
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-primary"
          data-web-shell-model-pending-indicator
          aria-hidden="true"
        />
      )}
      {showModelLabel && (
        <span className={styles.toolBtnText}>
          {pendingLabel ? (
            <>
              <span className="truncate">{displayText}</span>
              <span
                className="ms-1 shrink-0 text-muted-foreground rtl:rotate-180"
                aria-hidden="true"
              >
                →
              </span>
              <span
                className="ms-1 truncate text-muted-foreground"
                data-web-shell-model-pending-indicator
              >
                {pendingLabel}
              </span>
            </>
          ) : (
            displayText
          )}
        </span>
      )}
      <span className={styles.toolBtnArrow}>
        <ChevronDownIcon />
      </span>
    </button>
  );
});

export function ModelHealthSortButton({
  sortMode,
  touchSizing,
  language,
  onToggle,
}: {
  sortMode: ModelPickerSortMode;
  touchSizing: boolean;
  language: string;
  onToggle: () => void;
}) {
  const messages = getModelHealthMessages(language);
  return (
    <button
      type="button"
      className={`${styles.modelHealthSortBtn} ${
        sortMode === 'health' ? styles.modelHealthSortBtnActive : ''
      } ${touchSizing ? styles.modelHealthSortBtnTouch : ''}`}
      data-web-shell-model-health-sort={sortMode}
      aria-pressed={sortMode === 'health'}
      aria-label={messages.sortButtonAriaLabel}
      onClick={onToggle}
    >
      {sortMode === 'health' ? messages.sortHealth : messages.sortDefault}
    </button>
  );
}
