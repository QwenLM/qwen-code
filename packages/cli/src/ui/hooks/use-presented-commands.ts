/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { getReasoningEffortsForConfig } from '../../acp-integration/model-configuration.js';
import { t } from '../../i18n/index.js';
import { effortCommand } from '../commands/effort-command.js';
import type { SlashCommand } from '../commands/types.js';
import { useSubscriptionCommandVisibility } from './use-subscription-command-visibility.js';

export function usePresentedCommands(
  commands: readonly SlashCommand[],
  config: Config | null,
): readonly SlashCommand[] {
  const visible = useSubscriptionCommandVisibility(commands, config);
  const effort = useMemo(
    () => visible.find((command) => command.action === effortCommand.action),
    [visible],
  );
  const effortConfig = effort ? config : null;
  const subscribe = useCallback(
    (notify: () => void) => effortConfig?.onModelChange?.(notify) ?? (() => {}),
    [effortConfig],
  );
  // A catalog refresh can change the tiers without changing the model ID.
  const tiers = useSyncExternalStore(subscribe, () =>
    effortConfig
      ? getReasoningEffortsForConfig(effortConfig).join('|')
      : undefined,
  );

  return useMemo(() => {
    if (tiers === undefined) return visible;
    return visible.map((command) =>
      command === effort
        ? {
            ...command,
            argumentHint: tiers ? `[${tiers}]` : undefined,
            description: tiers
              ? command.description
              : t('The current model does not expose reasoning effort tiers.'),
          }
        : command,
    );
  }, [visible, effort, tiers]);
}
