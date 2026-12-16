/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { LayoutGridIcon, ListIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group';
import type { SessionOverviewViewMode } from './overview-view-mode';

export interface OverviewViewSwitchProps {
  value: SessionOverviewViewMode;
  onChange: (value: SessionOverviewViewMode) => void;
  disabled?: boolean;
  disabledHint?: string;
}

export function OverviewViewSwitch({
  value,
  onChange,
  disabled = false,
  disabledHint,
}: OverviewViewSwitchProps) {
  const { t } = useI18n();
  const listLabel = t('sessionsOverview.viewList');
  const cardsLabel = t('sessionsOverview.viewCards');
  const itemClassName = 'min-h-11 min-w-11 px-2 sm:min-h-7 sm:min-w-7';
  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => {
        if (disabled) return;
        if (next === 'list' || next === 'cards') onChange(next);
      }}
      variant="outline"
      size="sm"
      spacing={0}
      aria-label={t('sessionsOverview.viewMode')}
      className="ms-auto"
      data-testid="overview-view-switch"
    >
      <ToggleGroupItem
        value="list"
        disabled={disabled}
        title={disabled ? disabledHint : listLabel}
        aria-label={listLabel}
        className={itemClassName}
        data-testid="overview-view-list"
        data-web-shell-overview-view="list"
      >
        <ListIcon aria-hidden="true" />
        <span className="hidden sm:inline">{listLabel}</span>
      </ToggleGroupItem>
      <ToggleGroupItem
        value="cards"
        disabled={disabled}
        title={disabled ? disabledHint : cardsLabel}
        aria-label={
          disabled && disabledHint
            ? `${cardsLabel}: ${disabledHint}`
            : cardsLabel
        }
        className={itemClassName}
        data-testid="overview-view-cards"
        data-web-shell-overview-view="cards"
      >
        <LayoutGridIcon aria-hidden="true" />
        <span className="hidden sm:inline">{cardsLabel}</span>
      </ToggleGroupItem>
    </ToggleGroup>
  );
}
