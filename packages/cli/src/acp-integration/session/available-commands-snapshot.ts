/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AvailableCommand } from '@agentclientprotocol/sdk';
import type { Config } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { LoadedSettings } from '../../config/settings.js';
import { getAvailableCommands } from '../../nonInteractiveCliCommands.js';
import { getCommandSubcommandNames } from '../../services/commandMetadata.js';
import { getEffectiveSupportedModes } from '../../services/commandUtils.js';
import {
  CommandKind,
  type NonInteractiveSlashCommandPolicy,
} from '../../ui/commands/types.js';
import {
  inactiveExtensionSkillRefs,
  isInactiveExtensionSkill,
} from '../extension-skills.js';

const debugLogger = createDebugLogger('SESSION');

export interface AvailableCommandsSnapshot {
  availableCommands: AvailableCommand[];
  availableSkills?: string[];
  availableSkillDetails?: Array<{
    name: string;
    description?: string;
    filePath?: string;
    level?: string;
    modelInvocable?: boolean;
    extensionName?: string;
    authoredName?: string;
  }>;
}

export async function buildAvailableCommandsSnapshot(
  config: Config,
  abortSignal: AbortSignal = AbortSignal.timeout(10_000),
  settings?: LoadedSettings,
  executionPolicy?: NonInteractiveSlashCommandPolicy,
): Promise<AvailableCommandsSnapshot> {
  const slashCommands = await getAvailableCommands(
    config,
    abortSignal,
    'acp',
    settings,
    executionPolicy,
  );
  const inactiveSkillRefs = inactiveExtensionSkillRefs(config);

  const visibleSlashCommands = slashCommands.filter((cmd) => {
    if (cmd.kind !== CommandKind.SKILL || !cmd.skillDetail) return true;
    const isInactiveExtensionCommand =
      cmd.skillDetail.level === 'extension' &&
      isInactiveExtensionSkill(
        {
          name: cmd.skillDetail.name,
          authoredName: cmd.skillDetail.authoredName,
          level: 'extension',
          extensionName:
            'extensionName' in cmd.skillDetail &&
            typeof cmd.skillDetail.extensionName === 'string'
              ? cmd.skillDetail.extensionName
              : undefined,
        },
        inactiveSkillRefs,
      );
    return (
      config.isSkillEnabled(cmd.skillDetail) && !isInactiveExtensionCommand
    );
  });

  const availableCommands: AvailableCommand[] = visibleSlashCommands.map(
    (cmd) => {
      const acceptsInput =
        cmd.acceptsInput ??
        (cmd.kind !== CommandKind.BUILT_IN ||
          cmd.completion != null ||
          cmd.argumentHint != null ||
          (cmd.subCommands != null && cmd.subCommands.length > 0));
      return {
        name: cmd.name,
        description: cmd.description,
        input: acceptsInput ? { hint: cmd.argumentHint ?? '' } : null,
        _meta: {
          argumentHint: cmd.argumentHint,
          source: cmd.source,
          isSkill: cmd.kind === CommandKind.SKILL,
          sourceLabel: cmd.sourceLabel,
          supportedModes: getEffectiveSupportedModes(cmd),
          subcommands: getCommandSubcommandNames(cmd),
          modelInvocable: cmd.modelInvocable === true,
          // Carry aliases so a channel consumer (which only sees the wire snapshot,
          // not the command registry) can recognize an aliased command and avoid
          // tagging it. _meta is ACP's extension point; omitted when there are none
          // so command entries without aliases stay byte-identical on the wire.
          ...(cmd.altNames && cmd.altNames.length > 0
            ? { altNames: cmd.altNames }
            : {}),
        },
      };
    },
  );

  let availableSkills: string[] | undefined;
  const skillDetailsByName = new Map<
    string,
    NonNullable<AvailableCommandsSnapshot['availableSkillDetails']>[number]
  >();
  try {
    const skillManager = config.getSkillManager();
    if (skillManager) {
      const skills = (await skillManager.listSkills()).filter(
        (skill) =>
          config.isSkillEnabled(skill) &&
          !isInactiveExtensionSkill(skill, inactiveSkillRefs),
      );
      availableSkills = skills.map((skill) => skill.name);
      for (const skill of skills) {
        skillDetailsByName.set(skill.name, {
          name: skill.name,
          description: skill.description,
          filePath: skill.filePath,
          level: skill.level,
          modelInvocable: skill.disableModelInvocation !== true,
        });
      }
    }
  } catch (error) {
    debugLogger.error('Error loading available skills:', error);
  }

  for (const command of visibleSlashCommands) {
    if (command.kind !== CommandKind.SKILL || !command.skillDetail) {
      continue;
    }
    const existing = skillDetailsByName.get(command.skillDetail.name);
    if (command.skillDetail.level === 'extension' && !existing) {
      continue;
    }
    skillDetailsByName.set(command.skillDetail.name, {
      ...existing,
      ...command.skillDetail,
      modelInvocable: command.modelInvocable === true,
    });
  }
  const availableSkillDetails =
    skillDetailsByName.size > 0
      ? Array.from(skillDetailsByName.values())
      : undefined;
  // Always derive the name list from the details map so the two stay in sync.
  // skillManager only contributes its own skills to `availableSkills`, but the
  // slashCommands loop above also adds bundled skills to `skillDetailsByName`;
  // a `??=` would leave bundled skills in details but missing from the name
  // list whenever skillManager succeeded.
  availableSkills = availableSkillDetails?.map((skill) => skill.name);

  return {
    availableCommands,
    ...(availableSkills !== undefined ? { availableSkills } : {}),
    ...(availableSkillDetails !== undefined ? { availableSkillDetails } : {}),
  };
}
