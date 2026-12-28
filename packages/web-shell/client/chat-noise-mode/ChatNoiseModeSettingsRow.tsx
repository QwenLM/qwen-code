/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as React from 'react';
import { useI18n } from '../i18n';
import { Badge } from '../components/ui/badge';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select';
import { SettingsRow } from '../components/messages/settings/SettingsRow';
import { isChatNoiseMode, type ChatNoiseMode } from './chat-noise-mode';
import { useChatNoiseMode } from './use-chat-noise-mode';

export interface ChatNoiseModeSettingsRowProps {
  className?: string;
}

const MODE_OPTION_KEYS: ReadonlyArray<{
  value: ChatNoiseMode;
  labelKey: string;
}> = [
  { value: 'show-all', labelKey: 'settings.option.ui.chatNoiseMode.showAll' },
  {
    value: 'hide-successful',
    labelKey: 'settings.option.ui.chatNoiseMode.hideSuccessful',
  },
  { value: 'hide-all', labelKey: 'settings.option.ui.chatNoiseMode.hideAll' },
  { value: 'zen', labelKey: 'settings.option.ui.chatNoiseMode.zen' },
];

export const ChatNoiseModeSettingsRow = React.forwardRef<
  HTMLDivElement,
  ChatNoiseModeSettingsRowProps
>(function ChatNoiseModeSettingsRow({ className }, ref) {
  const { t } = useI18n();
  const { mode, setMode } = useChatNoiseMode();
  const label = t('settings.label.ui.chatNoiseMode');

  return (
    <div ref={ref} className={className} data-chat-noise-mode-settings>
      <SettingsRow
        title={label}
        description={t('settings.description.ui.chatNoiseMode')}
        metadata={
          <Badge variant="outline">{t('settings.scope.browser')}</Badge>
        }
        control={
          <Select
            value={mode}
            onValueChange={(next) => {
              if (isChatNoiseMode(next)) {
                setMode(next);
              }
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={label}
              className="w-[min(180px,50vw)] bg-background max-md:w-full"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="end">
              <SelectGroup>
                {MODE_OPTION_KEYS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {t(option.labelKey)}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        }
      />
    </div>
  );
});
