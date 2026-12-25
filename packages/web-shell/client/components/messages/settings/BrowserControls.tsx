/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useContext } from 'react';
import { ArrowKeyHistoryContext } from '../../../WebShellContexts';
import { useI18n } from '../../../i18n';
import { Badge } from '../../ui/badge';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../ui/select';
import { Switch } from '../../ui/switch';
import { SettingsRow } from './SettingsRow';

export function SettingSelect({
  value,
  onChange,
  options,
  ariaLabel,
  disabled = false,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string }>;
  ariaLabel: string;
  disabled?: boolean;
  placeholder?: string;
}) {
  return (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
      <SelectTrigger
        size="sm"
        aria-label={ariaLabel}
        className="w-[min(160px,50vw)] bg-background max-md:w-full"
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent position="popper" align="end">
        <SelectGroup>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}

export function ArrowKeyHistorySettingsRow() {
  const { t } = useI18n();
  const arrowKeyHistory = useContext(ArrowKeyHistoryContext);
  if (!arrowKeyHistory) return null;
  const label = t('settings.arrowKeyHistory.label');
  const disabled = arrowKeyHistory.setEnabled === undefined;
  return (
    <SettingsRow
      title={label}
      description={t(
        disabled
          ? 'settings.arrowKeyHistory.disabledByHost'
          : 'settings.arrowKeyHistory.description',
      )}
      metadata={<Badge variant="outline">{t('settings.scope.browser')}</Badge>}
      control={
        <Switch
          aria-label={label}
          checked={arrowKeyHistory.enabled}
          disabled={disabled}
          onCheckedChange={arrowKeyHistory.setEnabled}
        />
      }
    />
  );
}
