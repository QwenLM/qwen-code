/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
import { recordAutoSkillUsage } from '@qwen-code/qwen-code-core/skills/skill-curator.js';
import {
  getTurnSkillSnapshot,
  getSkillSource,
} from '@qwen-code/qwen-code-core/skills/turn-skill-snapshot.js';
import {
  buildSkillLlmContent,
  applySkillSideEffects,
  buildMcpDependencyWarning,
} from '@qwen-code/qwen-code-core/tools/skill-utils.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { appendToLastTextPart } from '@qwen-code/qwen-code-core/utils/partUtils.js';
import { dirname } from 'node:path';
import type { ICommandLoader } from './types.js';
import {
  writeSkillArgs,
  clearSkillArgs,
  staleArgsWarning,
  skillArgsNote,
  skillArgsPath,
} from './skill-args-file.js';
import type {
  SlashCommand,
  SlashCommandActionReturn,
  CommandSource,
} from '../ui/commands/types.js';
import { CommandKind } from '../ui/commands/types.js';
import { t } from '../i18n/index.js';
import { extensionOwnerLabel } from './commandMetadata.js';

const debugLogger = createDebugLogger('SKILL_COMMAND_LOADER');

export async function recordAutoSkillCommandUsage(
  config: Config | null,
  command: SlashCommand,
): Promise<void> {
  const detail = command.skillDetail;
  if (
    !config ||
    config.getShellExecutionSandbox?.() ||
    detail?.level !== 'project' ||
    !detail.filePath
  ) {
    return;
  }
  try {
    await recordAutoSkillUsage(config.getProjectRoot(), {
      name: detail.name,
      level: 'project',
      filePath: detail.filePath,
    });
  } catch (error) {
    debugLogger.warn(
      `Failed to record auto-skill command usage: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Loads user-level, project-level, and extension-level skills as slash
 * commands, making them directly invocable via /<skill-name>.
 *
 * - User/project skills: always model-invocable (same as bundled), unless
 *   disable-model-invocation is set.
 * - Extension skills: model-invocable only when description or whenToUse is
 *   present (same rule as plugin commands), unless disable-model-invocation
 *   is set.
 */
export class SkillCommandLoader implements ICommandLoader {
  constructor(private readonly config: Config | null) {}

  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    if (this.config?.getBareMode?.()) {
      debugLogger.debug('Bare mode enabled, skipping skill commands');
      return [];
    }

    const skillManager = this.config?.getSkillManager();
    if (!skillManager) {
      debugLogger.debug('SkillManager not available, skipping skill commands');
      return [];
    }

    try {
      const [userSkills, projectSkills, extensionSkills] = await Promise.all([
        skillManager.listSkills({ level: 'user' }),
        skillManager.listSkills({ level: 'project' }),
        skillManager.listSkills({ level: 'extension' }),
      ]);

      const allSkills = [...userSkills, ...projectSkills, ...extensionSkills];

      // Filter by source here; a global denylist would also hide unrelated
      // commands or skills with the same name.
      const visibleSkills = allSkills.filter(
        (skill) => this.config?.isSkillEnabled(skill) ?? true,
      );
      const nonUserInvocableCount = visibleSkills.filter(
        (skill) => skill.userInvocable === false,
      ).length;

      debugLogger.debug(
        `Loaded ${userSkills.length} user + ${projectSkills.length} project + ${extensionSkills.length} extension skill(s) as slash commands; ${allSkills.length - visibleSkills.length} disabled; ${nonUserInvocableCount} marked non-user-invocable`,
      );

      return visibleSkills.map((skill) => {
        const isExtension = skill.level === 'extension';

        // Extension skills need explicit description or whenToUse to be
        // model-invocable (same rule as plugin commands).
        // User/project skills are always model-invocable.
        const modelInvocable = skill.disableModelInvocation
          ? false
          : isExtension
            ? !!(skill.description || skill.whenToUse)
            : true;

        const sourceLabel = isExtension
          ? extensionOwnerLabel({
              name: skill.extensionName,
              displayName: skill.extensionDisplayName,
            })
          : skill.level === 'project'
            ? t('Project')
            : t('User');

        return {
          name: skill.name,
          description: skill.description,
          modelDescription: skill.description,
          kind: CommandKind.SKILL,
          source: (isExtension
            ? 'plugin-command'
            : 'skill-dir-command') as CommandSource,
          sourceLabel,
          sourceDetail: isExtension
            ? 'extension'
            : skill.level === 'project'
              ? 'project'
              : 'user',
          userInvocable: skill.userInvocable ?? true,
          modelInvocable,
          argumentHint: skill.argumentHint,
          whenToUse: skill.whenToUse,
          skillDetail: {
            name: skill.name,
            description: skill.description,
            filePath: skill.filePath,
            level: skill.level,
            ...(isExtension && skill.extensionName
              ? {
                  extensionName: skill.extensionName,
                  authoredName: skill.authoredName,
                }
              : {}),
          },
          action: async (context, _args): Promise<SlashCommandActionReturn> => {
            const snapshot = getTurnSkillSnapshot();
            const selected = snapshot
              ? snapshot.skills.find(
                  (candidate) =>
                    candidate.name === skill.name &&
                    candidate.level === skill.level &&
                    candidate.extensionName === skill.extensionName,
                )
              : skill;
            if (!selected || selected.userInvocable === false) {
              return {
                type: 'message',
                messageType: 'error',
                content: `Skill "${skill.name}" is unavailable in this turn.`,
              };
            }

            if (this.config?.getShellExecutionSandbox?.()) {
              return {
                type: 'message',
                messageType: 'error',
                content:
                  'Skill commands are not yet supported with tools.executionSandbox.',
              };
            }
            if (
              this.config &&
              !this.config.isSkillEnabled(getSkillSource(selected))
            ) {
              return {
                type: 'message',
                messageType: 'error',
                content: `Skill "${skill.name}" is disabled.`,
              };
            }
            // Read the body before applying side effects so a damaged skill
            // cannot arm grants/hooks when its instructions fail.
            let selectedBody: string;
            try {
              selectedBody = selected.body;
            } catch (error) {
              return {
                type: 'message',
                messageType: 'error',
                content: `Skill "${selected.name}" could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
              };
            }
            // Apply the skill's declared side effects — allowedTools and
            // frontmatter hooks — before its body is submitted, exactly as the
            // Skill tool does when the model invokes it. Registering only the
            // allowedTools here let a skill's PreToolUse gate silently fail
            // open on this path (#11067).
            await applySkillSideEffects(this.config, selected);

            const body = buildSkillLlmContent(
              dirname(selected.filePath),
              selectedBody,
            );

            // See BundledSkillLoader: the arguments are written down for the
            // skill to read, rather than transcribed by the model, and a bare
            // invocation erases any prior record so its authority is not reused.
            const rawArgs = context.invocation?.args ?? '';
            let content;
            if (rawArgs) {
              content = appendToLastTextPart(
                [{ text: body }],
                context.invocation!.raw +
                  (writeSkillArgs(skill.name, rawArgs)
                    ? skillArgsNote(skillArgsPath(skill.name), rawArgs)
                    : ''),
              );
            } else {
              // See BundledSkillLoader: a failed revocation leaves the earlier
              // run's posting authority on disk, and the skill must be told.
              content = [{ text: body }];
              if (!clearSkillArgs(skill.name)) {
                content = appendToLastTextPart(content, staleArgsWarning());
              }
            }
            // Same MCP dependency warning the Skill tool emits, so a
            // user-invoked activation also learns before the first tool
            // call fails opaquely (#17323 F3). The config is nullable on
            // this loader — without it there is nothing to check (#17323
            // R7-1). The skill the turn selected, as the body and the side
            // effects above: the one the command was registered with may
            // have changed since.
            const mcpWarning = this.config
              ? buildMcpDependencyWarning(this.config, selected)
              : '';
            if (mcpWarning) {
              content = appendToLastTextPart(content, mcpWarning);
            }

            return {
              type: 'submit_prompt',
              content,
            };
          },
        };
      });
    } catch (error) {
      debugLogger.error('Failed to load skill commands:', error);
      return [];
    }
  }
}
