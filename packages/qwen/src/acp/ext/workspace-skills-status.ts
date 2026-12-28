/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SkillDefinition, SkillManager } from '@qwen-code/core';
import {
  STATUS_SCHEMA_VERSION,
  type ServeStatusCell,
} from './workspace-mcp-status.js';

export type ServeSkillLevel = 'project' | 'user' | 'extension' | 'bundled';

export interface ServeWorkspaceSkillStatus extends ServeStatusCell {
  kind: 'skill';
  name: string;
  description: string;
  level: ServeSkillLevel;
  modelInvocable: boolean;
  disabledReason?: 'hard' | 'default' | 'inactive_extension';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
  userInvocable?: false;
  installedPath?: string;
  argumentHint?: string;
  model?: string;
  extensionName?: string;
  extensionDisplayName?: string;
}

export interface ServeWorkspaceSkillsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  skills: ServeWorkspaceSkillStatus[];
  errors?: ServeStatusCell[];
}

export type SkillManagerView = Pick<
  SkillManager,
  'getAllSkills' | 'getSkillState' | 'getLoadErrors'
>;

export interface WorkspaceSkillsHost {
  resolve(params: Record<string, unknown>): {
    readonly workspaceCwd: string;
    readonly skillManager?: SkillManagerView;
  };
}

export function mapSkillLevel(
  skill: Pick<SkillDefinition, 'source' | 'isBuiltin'>,
): ServeSkillLevel {
  switch (skill.source) {
    case 'project':
      return 'project';
    case 'user':
      return 'user';
    case 'plugin':
      return 'extension';
    case 'built-in':
      return 'bundled';
    default:
      return skill.isBuiltin ? 'bundled' : 'user';
  }
}

export function projectWorkspaceSkillsStatus(
  workspaceCwd: string,
  skillManager: SkillManagerView,
): ServeWorkspaceSkillsStatus {
  const skills = skillManager
    .getAllSkills()
    .filter((skill) => skill.managed?.userVisible !== false)
    .map((skill): ServeWorkspaceSkillStatus => {
      const resolved = skillManager.getSkillState(skill);
      const disabled = resolved.state === 'off' || skill.disabled === true;
      const modelInvocable =
        !disabled &&
        skill.disableModelInvocation !== true &&
        (resolved.state === 'on' || resolved.state === 'name-only');
      const disabledReason = disabled
        ? skill.managed?.disabled === true &&
          resolved.configuredState === undefined
          ? 'default'
          : 'hard'
        : undefined;
      const lockedScope =
        resolved.lockedBy === 'policy' ? ('system' as const) : undefined;
      const extensionDisplayName = skill.plugin?.displayName;

      return {
        kind: 'skill',
        status: disabled ? 'disabled' : 'ok',
        name: skill.name,
        description: skill.description ?? '',
        level: mapSkillLevel(skill),
        modelInvocable,
        ...(disabledReason ? { disabledReason } : {}),
        ...(lockedScope ? { lockedScope } : {}),
        ...(skill.userInvocable === false
          ? { userInvocable: false as const }
          : {}),
        ...(skill.location ? { installedPath: skill.location } : {}),
        ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
        ...(skill.model ? { model: skill.model } : {}),
        ...(skill.pluginName ? { extensionName: skill.pluginName } : {}),
        ...(extensionDisplayName ? { extensionDisplayName } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const loadErrors = skillManager.getLoadErrors();
  const errors: ServeStatusCell[] = loadErrors.map((err) => ({
    kind: 'skills',
    status: err.severity === 'warning' ? 'warning' : 'error',
    error: err.message,
  }));

  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    skills,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

export function handleWorkspaceSkillsStatus(
  params: Record<string, unknown>,
  host: WorkspaceSkillsHost,
): ServeWorkspaceSkillsStatus {
  const { workspaceCwd, skillManager } = host.resolve(params);
  if (!skillManager) {
    // Returning `initialized: false` lets serve fall back to local config
    // enumeration instead of latching an empty snapshot.
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: false,
      skills: [],
    };
  }
  try {
    return projectWorkspaceSkillsStatus(workspaceCwd, skillManager);
  } catch (error) {
    return {
      v: STATUS_SCHEMA_VERSION,
      workspaceCwd,
      initialized: false,
      skills: [],
      errors: [
        {
          kind: 'skills',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }
}
