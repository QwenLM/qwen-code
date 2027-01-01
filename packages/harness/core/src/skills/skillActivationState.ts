/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import type { SkillDefinition } from '@qwen-code/resource';
import { isWorkflowSkill } from '../workflows/workflow-skills.js';
import {
  getSlashCommandCandidate,
  resolveSlashCommandName,
} from '../utils/commandStyleText.js';

export interface SkillActivationContext {
  source: 'user' | 'model' | 'agent_preload';
  isMainSession?: boolean;
  /** Original canonical target supplied by the trusted slash/selection adapter. */
  userRequestedSkill?: string;
  turnId?: string;
}
export interface SkillInputProvenance {
  isUser: boolean;
  names: readonly string[];
  typedSlashName?: string;
  resolvedSlashSkill?: { name: string; definition?: SkillDefinition };
}
const inputProvenance = new AsyncLocalStorage<SkillInputProvenance>();
/** Private host execution scope: synthetic slash text cannot acquire user intent. */
export function withSkillInputProvenance<T>(
  provenance: SkillInputProvenance,
  callback: () => T,
): T {
  return inputProvenance.run(provenance, callback);
}

/** Extract the typed command token before matching it against the command catalog. */
export const getSkillSlashInputName = getSlashCommandCandidate;

/** Bind a command dispatched by the host to its original, canonical Skill. */
export function bindResolvedSkillCommand(
  rawInvocation: string | undefined,
  skillName: string,
  definition?: SkillDefinition | null,
): void {
  const input = inputProvenance.getStore();
  if (!input?.isUser || !input.typedSlashName || !rawInvocation) return;
  // A real command or alias wins over a longer directory name. Interpret
  // both sides with the same host resolution before granting user intent.
  const isDispatched = (name: string) => name === skillName;
  const typed = resolveSlashCommandName(input.typedSlashName, isDispatched);
  if (getSkillSlashInputName(rawInvocation, isDispatched) === typed) {
    input.resolvedSlashSkill ??= {
      name: skillName,
      definition: definition ?? undefined,
    };
  }
}

export function sameSkillDefinition(
  a: SkillDefinition,
  b: SkillDefinition,
): boolean {
  const keys = [
    'name',
    'directoryScope',
    'source',
    'location',
    'skillRoot',
    'body',
    'context',
    'agent',
    'shell',
    'model',
    'effort',
    'allowedTools',
    'hooks',
    'arguments',
    'pluginPath',
    'pluginId',
    'disableModelInvocation',
    'userInvocable',
    'managed',
  ] as const;
  return (
    !!a.getBody === !!b.getBody &&
    keys.every((key) => isDeepStrictEqual(a[key], b[key])) &&
    isDeepStrictEqual(
      isWorkflowSkill(a) ? a.workflow : undefined,
      isWorkflowSkill(b) ? b.workflow : undefined,
    )
  );
}

export async function waitForSkillActivationState(
  config: Config,
  skillName?: string,
): Promise<void> {
  await config.waitForSkillState(skillName);
}

/** Check availability and the prepared definition against the current snapshot. */
export function assertSkillAvailable(
  config: Config,
  name: string,
  preparedDefinition?: SkillDefinition,
) {
  config.assertSkillStateCurrent(name);
  const manager = config.getSkillManager();
  const skill = manager.getSkill(name);
  if (
    !skill ||
    skill.disabled ||
    !manager.isAdminEnabled() ||
    !config.isSkillsSupportEnabled()
  ) {
    throw new Error(`Skill "${name}" is unavailable.`);
  }
  if (preparedDefinition && !sameSkillDefinition(preparedDefinition, skill))
    throw new Error(
      `Skill "${name}" changed while preparing; invoke it again.`,
    );
  const state = manager.getSkillState(skill).state;
  if (state === 'off') throw new Error(`Skill "${name}" is unavailable.`);
  return { manager, skill, state };
}

/** Synchronous final check, immediately before the caller starts a side effect. */
export function assertSkillCanActivate(
  config: Config,
  name: string,
  context: SkillActivationContext,
  preparedDefinition?: SkillDefinition,
): SkillDefinition {
  const { manager, skill, state } = assertSkillAvailable(
    config,
    name,
    preparedDefinition,
  );
  const input = inputProvenance.getStore();
  const source =
    context.source === 'user' && input?.isUser === false
      ? 'model'
      : context.source;
  const directUser =
    source === 'user' &&
    (!input ||
      (input.isUser &&
        (input.resolvedSlashSkill
          ? input.resolvedSlashSkill.name === skill.name
          : input.names.includes(skill.name)))) &&
    (context.userRequestedSkill === undefined ||
      context.userRequestedSkill === skill.name);
  const typed =
    source === 'model' &&
    context.isMainSession !== false &&
    skill.userInvocable !== false &&
    manager.isUserSkillInvocation(context.turnId, skill.name);
  if (source === 'user' && skill.userInvocable === false)
    throw new Error(`Skill "${name}" cannot be invoked by users.`);
  if (
    !(directUser || typed) &&
    (state === 'user-invocable-only' || skill.disableModelInvocation)
  ) {
    throw new Error(
      `Skill "${name}" cannot be activated via the Skill tool without explicit user invocation${skill.disableModelInvocation ? ' due to disable-model-invocation' : ''}.`,
    );
  }
  if (
    source === 'model' &&
    context.isMainSession !== false &&
    !manager.isSkillAllowedForMainSession(skill.name)
  ) {
    throw new Error(
      `Skill "${name}" is not in this session's skills allowlist.`,
    );
  }
  return skill;
}

/** A completed activation can only register hooks for a current definition. */
export function isSkillHookAvailable(
  config: Config,
  original: SkillDefinition,
): boolean {
  const manager = config.getSkillManager();
  const skill = manager.getSkill(original.name);
  return (
    !!skill &&
    !skill.disabled &&
    skill.source === original.source &&
    skill.location === original.location &&
    isDeepStrictEqual(skill.hooks, original.hooks) &&
    manager.getSkillState(skill).state !== 'off' &&
    manager.isAdminEnabled()
  );
}

export function assertSkillHookCanRun(
  config: Config,
  original: SkillDefinition,
): void {
  config.assertSkillStateCurrent(original.name);
  if (!isSkillHookAvailable(config, original)) {
    throw new Error(`Hooks for skill "${original.name}" are unavailable.`);
  }
}
