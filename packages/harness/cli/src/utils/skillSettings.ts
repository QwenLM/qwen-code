/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import {
  applyAuthorSkillRestriction,
  getSkillStateLocks,
  resolveSkillState,
  type ResolvedSkillState,
  type SkillOverrideLayers,
  type SkillOverrideScope,
  type SkillOverrideState,
  type SkillStateIdentity,
  type SkillStateLock,
} from '@qwen-code/core';
import { SettingScope } from '@qwen-code/resource';
import type { CommandSettings } from '../config/createCliSettingsService.js';
import type { FeatureActionResult } from './featureToggleUtils.js';
import {
  getSkillOverrideLayers,
  readSkillOverrideMap,
  isSkillSettingsFileWritable,
} from './skillSettingsContext.js';

export { getSkillOverrideLayers } from './skillSettingsContext.js';
export type { ModifiedScope } from './featureToggleUtils.js';

const skillNameSchema = z
  .string()
  .min(1)
  .max(500)
  .refine((name) => name !== '__proto__', 'Reserved skill name');

const editSchema = z
  .object({
    name: skillNameSchema,
    state: z.enum(['on', 'name-only', 'user-invocable-only', 'off']),
    handles: z
      .object({
        unqualified_name: z.string().max(500).optional(),
        aliases: z.array(z.string().max(500)).max(20).optional(),
        bare_name_reserved: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type SkillOverrideEdit = z.infer<typeof editSchema>;
export interface SkillOverrideEditResult {
  ok: true;
  written: SkillOverrideEdit;
  changed: boolean;
}
export function parseSkillOverrideEdit(value: unknown): SkillOverrideEdit {
  return editSchema.parse(value);
}
export interface SkillOverrideEditOptions {
  scope?: SettingScope;
  identities?: readonly SkillStateIdentity[];
  requireDiscovered?: boolean;
}

/** Single-entry, locked read/modify/write. Never clears another scope or skill. */
export function editSkillOverride(
  settings: CommandSettings,
  input: SkillOverrideEdit,
  options: SkillOverrideEditOptions = {},
): SkillOverrideEditResult {
  const edit = parseSkillOverrideEdit(input);
  const { changed } = persistSkillOverride(settings, edit, options);
  return { ok: true, written: edit, changed };
}

export function restoreSkillInheritance(
  settings: CommandSettings,
  name: string,
  identities?: readonly SkillStateIdentity[],
): ResolvedSkillState {
  return persistSkillOverride(
    settings,
    { name: skillNameSchema.parse(name) },
    { identities },
  ).effective;
}

interface SkillOverrideWriteResult {
  changed: boolean;
  effective: ResolvedSkillState;
  writtenState?: SkillOverrideState;
  lockedBy?: SkillStateLock;
}

function persistSkillOverride(
  settings: CommandSettings,
  edit: Omit<SkillOverrideEdit, 'state'> & { state?: SkillOverrideState },
  options: SkillOverrideEditOptions,
  allowAuthorLockedEnable = false,
): SkillOverrideWriteResult {
  const scope = options.scope ?? SettingScope.Local;
  if (
    ![SettingScope.User, SettingScope.Project, SettingScope.Local].includes(
      scope,
    )
  )
    throw new Error(`Invalid skill settings scope: ${scope}`);
  const file = settings.forScope(
    scope as SettingScope.User | SettingScope.Project | SettingScope.Local,
  );
  if (
    !isSkillSettingsFileWritable(file.path) ||
    file.readOnly ||
    (scope !== SettingScope.User && !settings.isTrusted)
  )
    throw new Error(
      `Cannot persist skill settings to ${scope}: source is excluded, untrusted, or read-only`,
    );
  const suppliedIdentity: SkillStateIdentity = {
    name: edit.name,
    unqualifiedName: edit.handles?.bare_name_reserved
      ? undefined
      : edit.handles?.unqualified_name,
    aliases: edit.handles?.aliases,
    bareNameReserved: edit.handles?.bare_name_reserved,
  };
  const identities =
    options.identities?.filter((entry) => entry.name === edit.name) ?? [];
  const normalizedName = edit.name.toLowerCase();
  if (!identities.length) {
    const caseMatches = [
      ...new Set(
        options.identities
          ?.map((entry) => entry.name)
          .filter((name) => name.toLowerCase() === normalizedName),
      ),
    ].sort();
    if (caseMatches.length) {
      throw new Error(
        `Skill "${edit.name}" does not match the exact name. Use ${caseMatches.map((name) => JSON.stringify(name)).join(' or ')}.`,
      );
    }
    if (options.requireDiscovered) {
      throw new Error(
        `Skill "${edit.name}" was not discovered. Run the command from its project directory or include it with --add-dir.`,
      );
    }
  }
  const matchingIdentities = identities.length ? identities : [suppliedIdentity];
  if (identities.some((entry) => entry.managed))
    throw new Error(`Skill ${edit.name} is managed by the organization`);
  const scopeKey = scope.toLowerCase() as 'user' | 'project' | 'local';
  let outcome: SkillOverrideWriteResult | undefined;
  let failure: unknown;
  const success = settings.mutateScope(
    scope as SettingScope.User | SettingScope.Project | SettingScope.Local,
    (editor) => {
      try {
        const layers = getSkillOverrideLayers(settings, {
          scope: scopeKey,
          editor,
        });
        const lockedBy = getSkillStateLocks(matchingIdentities, layers).get(
          edit.name,
        );
        const allowedState =
          edit.state && applyAuthorSkillRestriction(edit.state, lockedBy);
        const state = edit.state;
        if (
          lockedBy &&
          (lockedBy !== 'author' ||
            (!allowAuthorLockedEnable && state !== allowedState))
        )
          throw new Error(`Skill ${edit.name} is locked by ${lockedBy}`);
        const before = matchingIdentities.map(
          (entry) => resolveSkillState(entry, layers).state,
        );
        const overridePath = ['skillOverrides', edit.name];
        if (state === undefined) {
          editor.delete(overridePath);
        } else {
          editor.set(overridePath, state);
        }
        // Discovery is local to this workspace. Shared settings can still
        // match differently cased skills in another workspace or checkout.
        if (
          state !== undefined &&
          scope === SettingScope.Local &&
          identities.length &&
          !options.identities?.some(
            (skill) =>
              skill.name !== edit.name &&
              skill.name.toLowerCase() === normalizedName,
          )
        ) {
          const disabled = editor.get('skills.disabled');
          if (Array.isArray(disabled)) {
            const remaining = disabled.filter(
              (entry) =>
                typeof entry !== 'string' ||
                entry.includes('$') ||
                entry.toLowerCase() !== normalizedName,
            );
            if (remaining.length !== disabled.length) {
              if (remaining.length) editor.set('skills.disabled', remaining);
              else editor.delete('skills.disabled');
            }
          }
        }
        const afterLayers: SkillOverrideLayers = {
          ...layers,
          [scopeKey]: readSkillOverrideMap(
            editor.get('skillOverrides'),
            file.path,
          ),
        };
        const after = matchingIdentities.map((entry) =>
          resolveSkillState(entry, afterLayers),
        );
        const localLegacy = layers.legacyDisabled?.local;
        if (
          state === undefined &&
          !(localLegacy && Object.hasOwn(localLegacy, normalizedName)) &&
          after.some((result) => result.configuredBy === 'local')
        )
          throw new Error(
            `Skill "${edit.name}" still has a local override under its short name. Review that entry in ${file.path}.`,
          );
        outcome = {
          changed: after.some((result, index) => before[index] !== result.state),
          effective: after[0]!,
          writtenState: state,
          lockedBy,
        };
      } catch (error) {
        failure = error;
        throw error;
      }
    },
  );
  if (!success || !outcome)
    throw failure ?? new Error(`Failed to save skill settings in ${file.path}`);
  return outcome;
}

export interface SkillActionResult
  extends Omit<FeatureActionResult, 'featureName'> {
  skillName: string;
  writtenState?: SkillOverrideState;
  effectiveState?: SkillOverrideState;
  effectiveSource?: SkillOverrideScope;
  authorRestricted?: boolean;
  lockedBy?: SkillStateLock;
}
function toggleSkill(
  settings: CommandSettings,
  skillName: string,
  state: 'on' | 'off',
  scope: SettingScope,
  identities?: readonly SkillStateIdentity[],
): SkillActionResult {
  const action = state === 'on' ? 'enable' : 'disable';
  try {
    const { effective, writtenState, lockedBy } = persistSkillOverride(
      settings,
      parseSkillOverrideEdit({ name: skillName, state }),
      { scope, identities },
      state === 'on',
    );
    return {
      status: 'success',
      skillName,
      action,
      modifiedScopes: [
        {
          scope,
          path: settings.forScope(
            scope as
              | SettingScope.User
              | SettingScope.Project
              | SettingScope.Local,
          ).path,
        },
      ],
      alreadyInStateScopes: [],
      writtenState,
      effectiveState: effective.state,
      effectiveSource: effective.configuredBy,
      authorRestricted:
        identities?.find((entry) => entry.name === skillName)
          ?.disableModelInvocation === true &&
        effective.state === 'user-invocable-only',
      lockedBy,
    };
  } catch (error) {
    return {
      status: 'error',
      skillName,
      action,
      modifiedScopes: [],
      alreadyInStateScopes: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
export function enableSkill(
  settings: CommandSettings,
  skillName: string,
  scope: SettingScope = SettingScope.Local,
  identities?: readonly SkillStateIdentity[],
): SkillActionResult {
  return toggleSkill(settings, skillName, 'on', scope, identities);
}
export function disableSkill(
  settings: CommandSettings,
  skillName: string,
  scope: SettingScope = SettingScope.Local,
  identities?: readonly SkillStateIdentity[],
): SkillActionResult {
  return toggleSkill(settings, skillName, 'off', scope, identities);
}
