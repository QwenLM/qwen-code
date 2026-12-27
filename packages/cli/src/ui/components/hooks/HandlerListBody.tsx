/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useDialogSize } from '../../contexts/DialogSizeContext.js';
import { hasInvalidCommandHookArgs } from '@qwen-code/qwen-code-core/hooks/hookRegistry.js';
import {
  formatCommandHook,
  HooksConfigSource,
  HookType,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type { HookConfigDisplayInfo } from './types.js';
import { getConfigSourceDisplay } from './sourceLabels.js';
import { t } from '../../../i18n/index.js';

interface HandlerListBodyProps {
  configs: HookConfigDisplayInfo[];
  selectedIndex: number;
}

export function HandlerListBody({
  configs,
  selectedIndex,
}: HandlerListBodyProps): React.JSX.Element {
  const { columns: terminalWidth } = useDialogSize();
  const commandWidth = Math.floor(terminalWidth * 0.65);
  const sourceWidth = Math.floor(terminalWidth * 0.3);

  return (
    <>
      <Text bold color={theme.text.primary}>
        {t('Configured hooks:')}
      </Text>
      {configs.map((config, index) => {
        const isSelected = index === selectedIndex;
        // Only project hooks withheld by the approval gate are listed disabled.
        const gateDisplay = config.enabled
          ? ''
          : ` · ${config.rejected ? t('disabled (rejected)') : t('disabled (not approved)')}`;
        const listDisplay = config.disabledByList
          ? ` · ${t('disabled (hooks.disabled)')}`
          : config.disabledByConfig
            ? ` · ${t('disabled (enabled: false)')}`
            : '';
        const sourceDisplay = `${getConfigSourceDisplay(config)}${gateDisplay}${listDisplay}`;
        const hookDisplay = describeHook(config);
        const typeDisplay = formatTypeDisplay(config);
        const healthDisplay =
          config.health && config.health.status !== 'ok'
            ? `[${config.health.status}] `
            : '';
        const skippedLabel =
          config.enabled &&
          config.source !== HooksConfigSource.Session &&
          hasInvalidCommandHookArgs({ ...config.config })
            ? `${t('skipped (invalid args)')} · `
            : '';

        return (
          <Box key={index}>
            <Box width={commandWidth}>
              <Box minWidth={2}>
                <Text
                  color={isSelected ? theme.text.accent : theme.text.primary}
                >
                  {isSelected ? '❯' : ' '}
                </Text>
              </Box>
              <Text
                color={isSelected ? theme.text.accent : theme.text.primary}
                bold={isSelected}
                wrap="wrap"
              >
                {`${index + 1}. [${typeDisplay}] ${healthDisplay}${skippedLabel}${hookDisplay}`}
              </Text>
            </Box>
            <Box width={2} />
            <Box width={sourceWidth}>
              <Text color={theme.text.secondary} wrap="wrap">
                {sourceDisplay}
              </Text>
            </Box>
          </Box>
        );
      })}
      <Box marginTop={1}>
        <Text color={theme.text.secondary}>
          {t('Space or d to toggle · Enter to select · Esc to go back')}
        </Text>
      </Box>
    </>
  );
}

function describeHook(info: HookConfigDisplayInfo): string {
  const { config } = info;
  switch (config.type) {
    case HookType.Command:
      return config.command ? formatCommandHook(config) : '';
    case HookType.Http:
      return config.name || config.url || '';
    case HookType.Function:
      return config.name || config.id || 'function-hook';
    case HookType.Prompt: {
      const promptText = config.prompt || '';
      const maxLength = 50;
      return (
        config.name ||
        (promptText.length > maxLength
          ? promptText.slice(0, maxLength) + '...'
          : promptText)
      );
    }
    default: {
      const _exhaustive: never = config;
      void _exhaustive;
      return '';
    }
  }
}

function formatTypeDisplay(info: HookConfigDisplayInfo): string {
  const { config } = info;
  const isAsync = config.type === HookType.Command && config.async === true;
  return isAsync ? `${config.type} async` : String(config.type);
}
