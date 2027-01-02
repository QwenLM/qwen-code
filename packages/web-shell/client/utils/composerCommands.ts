/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandInfo } from '../adapters/types';
import {
  getLocalCommands,
  localizeBuiltinDescriptions,
  skillDescriptionKey,
} from '../constants/localCommands';
import type { ResolvedWebShellBackendCapabilities } from '../customization';
import { mergeCommands } from '../hooks/daemonSessionMappers';
import { isBackendSlashCommandBlocked } from '../hooks/useBackendContextUsageSync';
import type { useI18n } from '../i18n';
import { isModelSetupCommand } from '../modelManagement';
import {
  getCommandDisplayCategory,
  type SlashCommandVisibility,
} from './commandDisplay';

type Translate = ReturnType<typeof useI18n>['t'];

export function buildComposerCommands(options: {
  t: Translate;
  connectionCommands: CommandInfo[];
  localCommandOptions?: Parameters<typeof getLocalCommands>[1];
  visibility: SlashCommandVisibility;
  backendCaps: Pick<
    ResolvedWebShellBackendCapabilities,
    'plan' | 'contextUsage' | 'approval' | 'tasks'
  >;
  backendCompressContext?: unknown;
  allowAdd: boolean;
  subscriptionAvailable: boolean;
}): CommandInfo[] {
  const {
    t,
    connectionCommands,
    localCommandOptions,
    visibility,
    backendCaps,
    backendCompressContext,
    allowAdd,
    subscriptionAvailable,
  } = options;
  return localizeBuiltinDescriptions(
    mergeCommands(
      visibility,
      connectionCommands,
      getLocalCommands(t, localCommandOptions),
    ),
    t,
    { allowCompressInstructions: !backendCompressContext },
  )
    .filter(
      (command) => !isBackendSlashCommandBlocked(command.name, backendCaps),
    )
    .filter(
      (command) =>
        subscriptionAvailable ||
        !['logout', 'upgrade'].includes(command.name) ||
        Boolean(command.source && command.source !== 'builtin-command'),
    )
    .filter(
      (command) =>
        allowAdd ||
        !isModelSetupCommand(`/${command.name}`, connectionCommands),
    )
    .map((command) => {
      if (getCommandDisplayCategory(command) !== 'skill') return command;
      const skillKey = skillDescriptionKey(command.name);
      if (!skillKey) return command;
      return { ...command, description: t(skillKey) };
    });
}
