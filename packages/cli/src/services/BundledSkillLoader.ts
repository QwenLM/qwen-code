/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '@qwen-code/qwen-code-core';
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
import type {
  SlashCommand,
  SlashCommandActionReturn,
} from '../ui/commands/types.js';
import { CommandKind } from '../ui/commands/types.js';
import { t } from '../i18n/index.js';
import {
  writeSkillArgs,
  clearSkillArgs,
  staleArgsWarning,
  skillArgsNote,
  skillArgsPath,
} from './skill-args-file.js';

const debugLogger = createDebugLogger('BUNDLED_SKILL_LOADER');

/**
 * Loads bundled skills as slash commands, making them directly invocable
 * via /<skill-name> (e.g., /review).
 */
export class BundledSkillLoader implements ICommandLoader {
  constructor(private readonly config: Config | null) {}

  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    if (this.config?.getBareMode?.()) {
      debugLogger.debug('Bare mode enabled, skipping bundled skills');
      return [];
    }

    const skillManager = this.config?.getSkillManager();
    if (!skillManager) {
      debugLogger.debug('SkillManager not available, skipping bundled skills');
      return [];
    }

    try {
      const allSkills = await skillManager.listSkills({ level: 'bundled' });

      // Hide skills whose allowedTools require cron when cron is disabled
      const cronEnabled = this.config?.isCronEnabled() ?? false;
      const cronVisible = allSkills.filter((skill) => {
        if (
          !cronEnabled &&
          skill.allowedTools?.some((t) => t.startsWith('cron_'))
        ) {
          debugLogger.debug(
            `Hiding skill "${skill.name}" because cron is not enabled`,
          );
          return false;
        }
        return true;
      });

      // Apply user-controlled `skills.disabled` filter HERE so disabling a
      // bundled skill cannot accidentally hide a same-named built-in
      // command or MCP prompt (which would happen if we routed this
      // through `CommandService`'s global denylist instead).
      const disabled =
        this.config?.getDisabledSkillNames() ?? new Set<string>();
      const skills = cronVisible.filter(
        (skill) => !disabled.has(skill.name.toLowerCase()),
      );

      debugLogger.debug(
        `Loaded ${skills.length} bundled skill(s) as slash commands; ${cronVisible.length - skills.length} hidden by skills.disabled`,
      );

      return skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        modelDescription: skill.description,
        kind: CommandKind.SKILL,
        source: 'bundled-skill' as const,
        sourceLabel: t('Skill'),
        userInvocable: skill.userInvocable ?? true,
        modelInvocable: !skill.disableModelInvocation,
        argumentHint: skill.argumentHint,
        whenToUse: skill.whenToUse,
        skillDetail: {
          name: skill.name,
          description: skill.description,
          level: skill.level,
        },
        action: async (context, _args): Promise<SlashCommandActionReturn> => {
          const selected =
            getTurnSkillSnapshot()?.skills.find(
              (candidate) => candidate.name === skill.name,
            ) ?? skill;
          if (selected.userInvocable === false) {
            return {
              type: 'message',
              messageType: 'error',
              content: `Skill "${selected.name}" is unavailable in this turn.`,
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
          // Re-check enabledness here, not just in the load-time filter above:
          // `skills.disabled` can change after the command registry was built,
          // and a stale command must not install a disabled skill's side
          // effects. `SkillCommandLoader` refuses the same way.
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
          // Read the body before applying side effects so a damaged installed
          // skill cannot arm grants/hooks/workflows when its instructions fail.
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
          // frontmatter hooks — before its body is submitted, matching the
          // Skill tool's model-invocation path (#11067).
          await applySkillSideEffects(this.config, selected);

          // Resolve template variables in skill body
          let body = selectedBody;
          const modelId = this.config?.getModel()?.trim() || '';
          const cliVersion = this.config?.getCliVersion()?.trim() || 'unknown';
          if (selected.level === 'bundled') {
            body = body.replaceAll('{{cliVersion}}', cliVersion);
          }
          if (
            selected.level === 'bundled' &&
            (body.includes('{{model}}') || body.includes('YOUR_MODEL_ID'))
          ) {
            body = body.replaceAll('{{model}}', modelId);
            body = body.replaceAll('YOUR_MODEL_ID', modelId);
            // Prepend model identity as a top-level declaration so the LLM
            // cannot miss it even if it doesn't copy the template exactly.
            if (modelId) {
              body = `YOUR_MODEL_ID="${modelId}"\n\n${body}`;
            }
          }

          const skillPrompt = buildSkillLlmContent(
            dirname(selected.filePath),
            body,
            selected,
            this.config,
          );

          // Write the arguments down before the model gets a say in them. A
          // skill that needs them as data used to ask the model to copy them
          // into a file, and `/review 6771` was duly copied as `--effort high`
          // — an example lifted out of the skill's own docs. The parser then did
          // its job perfectly on the wrong input, reviewed the local working
          // tree instead of the pull request, found it clean, and reported
          // "no changes to review".
          const rawArgs = context.invocation?.args ?? '';
          let content;
          if (rawArgs) {
            content = appendToLastTextPart(
              [{ text: skillPrompt }],
              context.invocation!.raw +
                (writeSkillArgs(skill.name, rawArgs)
                  ? skillArgsNote(skillArgsPath(skill.name), rawArgs)
                  : ''),
            );
          } else {
            // A bare invocation records no arguments — and must erase any record
            // an earlier argument-bearing run left, or that run's posting
            // authority is inherited by this one. If the erase FAILS, the stale
            // record is still on disk and `submit` will still trust it, so the
            // skill is told: silence here would let a `/review 6771 --comment`
            // from earlier in the session authorise this bare run's post.
            content = [{ text: skillPrompt }];
            if (!clearSkillArgs(skill.name)) {
              content = appendToLastTextPart(content, staleArgsWarning());
            }
          }
          // Same MCP dependency warning the Skill tool emits, so a
          // user-invoked bundled activation also learns before the first
          // tool call fails opaquely (#17323 F3). The skill the turn
          // selected, as the body above: the one the command was registered
          // with may have changed since.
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
      }));
    } catch (error) {
      debugLogger.error('Failed to load bundled skills:', error);
      return [];
    }
  }
}
