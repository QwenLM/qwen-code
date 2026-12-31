/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import type {
  WorkspaceReloadParams,
  WorkspaceReloadResult,
} from '@qwen-code/acp-protocol/child/families/lifecycle.js';
import type {
  PermissionRuleSet,
  PermissionRulesParams,
  PermissionSettingsScope,
  QwenPermissionSettings,
} from '@qwen-code/acp-protocol/child/families/mode-model.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { AcpServerParams } from '@qwen-code/cli/acp';
import { runLogger } from '@qwen-code/core';
import {
  getCommentJsonProperty,
  mutateSettingsFile,
  resolveEnvVarsInObject,
  setCommentJsonProperty,
} from '@qwen-code/resource';
import {
  getGlobalQwenDirLite,
  getSystemDefaultsPath,
  getSystemSettingsPath,
  SETTINGS_DIRECTORY_NAME,
} from '@qwen-code/settings/config/storage-paths-lite.js';
import {
  customDeepMerge,
  type MergeableObject,
} from '@qwen-code/settings/utils/deepMerge.js';
import { describeLegacyToolName } from '../../legacy-tool-names.js';
import { asWireRecord } from '../child-protocol.js';
import { isWorkspaceSettingsActive, readSettingsObject } from './language.js';

function permissionRules(settings: Record<string, unknown>): PermissionRuleSet {
  const read = (key: string) => {
    const rules = getCommentJsonProperty(settings, ['permissions', key]);
    return Array.isArray(rules)
      ? rules.filter((rule): rule is string => typeof rule === 'string')
      : [];
  };
  return { allow: read('allow'), ask: read('ask'), deny: read('deny') };
}

function normalizeRules(input: unknown, existing: string[]): string[] {
  if (!Array.isArray(input) || input.length > 500) {
    throw RequestError.invalidParams(undefined, 'Expected at most 500 rules');
  }
  const previous = new Set(existing.map((rule) => rule.trim()));
  const rules = new Set<string>();
  for (const item of input) {
    const rule = typeof item === 'string' ? item.trim() : '';
    // A previously saved malformed rule may survive an unrelated edit.
    if (
      !rule ||
      rule.length > 512 ||
      (rule.includes('(') && !rule.endsWith(')') && !previous.has(rule))
    ) {
      throw RequestError.invalidParams(undefined, 'Invalid permission rule');
    }
    const problem = describeLegacyToolName(rule);
    if (problem) throw RequestError.invalidParams(undefined, problem);
    rules.add(rule);
  }
  return [...rules];
}

function isOwnWorkspace(root: string, cwd: string): boolean {
  const primary = realpathSync(root);
  const relative = path.relative(primary, realpathSync(cwd));
  if (!relative) return true;
  if (path.isAbsolute(relative) || relative.split(path.sep)[0] === '..')
    return false;
  let current = primary;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    if (existsSync(path.join(current, '.git'))) return false;
  }
  return true;
}

export function createWorkspaceReload(
  manager: Pick<AcpServerParams['manager'], 'reloadSettingsForAllSessions'>,
  primary: string,
  isTrusted: (cwd: string) => boolean,
) {
  // Only diff disk settings here. Harness applies the session's own settings.
  function snapshot() {
    const files = [
      getSystemDefaultsPath(),
      path.join(getGlobalQwenDirLite(), 'settings.json'),
    ];
    if (isTrusted(primary) && isWorkspaceSettingsActive(primary, process.env)) {
      const dir = path.join(primary, SETTINGS_DIRECTORY_NAME);
      files.push(
        path.join(dir, 'settings.json'),
        path.join(dir, 'settings.local.json'),
      );
    }
    files.push(getSystemSettingsPath());
    return customDeepMerge(
      () => undefined,
      ...(files.map(readSettingsObject) as MergeableObject[]),
    );
  }
  let previous: Record<string, unknown> | undefined;
  let applyingChange = false;

  function initialize() {
    previous = snapshot();
  }

  async function reload(
    rawParams: WorkspaceReloadParams,
    tightening = false,
  ): Promise<WorkspaceReloadResult> {
    const params = asWireRecord(rawParams);
    if (
      params['modelPreferencesOnly'] === true ||
      params['generatedUiOnly'] === true
    ) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
      );
    }
    const cwd = params['cwd'] ?? primary;
    if (typeof cwd !== 'string' || !cwd || cwd.includes('\0')) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid workspace directory',
      );
    }
    if (tightening && !isOwnWorkspace(primary, cwd)) {
      throw RequestError.invalidParams(undefined, 'Unrelated workspace');
    }
    const current = snapshot();
    const changedKeys = [
      ...new Set([...Object.keys(previous ?? {}), ...Object.keys(current)]),
    ].filter(
      (key) => JSON.stringify(previous?.[key]) !== JSON.stringify(current[key]),
    );
    previous = current;
    const outcomes = await manager.reloadSettingsForAllSessions({
      scopes: [
        'permissions',
        'approvalMode',
        'tools',
        'providers',
        'hooks',
        'skills',
      ],
      onBusy: tightening ? 'interrupt' : 'skip',
    });
    const sessionsRefreshed: string[] = [];
    const sessionsSkipped: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.ok && outcome.skipped.length === 0) {
        sessionsRefreshed.push(outcome.sessionId);
      } else {
        sessionsSkipped.push(outcome.sessionId);
      }
    }
    return {
      env: { updatedKeys: [], removedKeys: [] },
      changedKeys,
      sessionsRefreshed,
      sessionsSkipped,
    };
  }

  function checkPermissionRoot(cwd: unknown) {
    if (
      typeof cwd !== 'string' ||
      !path.isAbsolute(cwd) ||
      !existsSync(cwd) ||
      path.relative(realpathSync(primary), realpathSync(cwd)) !== ''
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid workspace directory',
      );
    }
  }

  async function setPermissionRules(
    rawParams: PermissionRulesParams,
  ): Promise<QwenPermissionSettings> {
    const params = asWireRecord(rawParams);
    const { scope, ruleType, rules } = params;
    if (
      (scope !== 'workspace' && scope !== 'user') ||
      (ruleType !== 'allow' && ruleType !== 'ask' && ruleType !== 'deny')
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid permission scope or rule type',
      );
    }
    checkPermissionRoot(params['cwd']);
    const trusted = isTrusted(primary);
    const active = trusted && isWorkspaceSettingsActive(primary, process.env);
    if (scope === 'workspace' && !active) {
      throw new RequestError(-32005, 'Workspace settings are unavailable.');
    }
    const userPath = path.join(getGlobalQwenDirLite(), 'settings.json');
    const workspacePath = path.join(
      primary,
      SETTINGS_DIRECTORY_NAME,
      'settings.json',
    );
    const read = (file: string) =>
      resolveEnvVarsInObject(permissionRules(readSettingsObject(file)));
    const defaults = read(getSystemDefaultsPath());
    const system = read(getSystemSettingsPath());
    const user = {
      path: userPath,
      rules: scope === 'workspace' ? read(userPath) : permissionRules({}),
    };
    const workspace = {
      path: workspacePath,
      rules:
        scope === 'user' && active ? read(workspacePath) : permissionRules({}),
    };
    const target = scope === 'workspace' ? workspace : user;
    mutateSettingsFile(
      target.path,
      (latest) => {
        const current = permissionRules(latest);
        const next = normalizeRules(rules, current[ruleType]);
        target.rules = { ...resolveEnvVarsInObject(current), [ruleType]: next };
        return setCommentJsonProperty(latest, ['permissions', ruleType], next);
      },
      scope === 'workspace'
        ? { writeRoot: primary, protectedPaths: [userPath] }
        : { newFileMode: 0o600 },
    );
    // The bridge fans out only after the writer returns the saved settings.
    const results = await reloadPermissions(scope, false);
    for (const result of results) {
      if (!result.ok || result.skipped.length > 0) {
        runLogger.warn(
          `Permission rules saved but not applied to session ${result.sessionId}`,
        );
      }
    }
    const layers = [defaults, user.rules, workspace.rules, system];
    const union = (key: keyof PermissionRuleSet) => [
      ...new Set(layers.flatMap((layer) => layer[key])),
    ];
    return {
      v: 1,
      user,
      workspace,
      isTrusted: trusted,
      merged: { allow: union('allow'), ask: union('ask'), deny: union('deny') },
    };
  }

  function reloadPermissions(
    scope: PermissionSettingsScope,
    tightening: boolean,
  ) {
    return manager.reloadSettingsForAllSessions({
      scopes: ['permissions'],
      ...(scope === 'workspace' ? { cwd: primary } : {}),
      onBusy: tightening ? 'interrupt' : 'skip',
    });
  }

  async function applySettingsChange(
    cwd: string,
    tightening: boolean,
    permissionScope?: PermissionSettingsScope,
  ) {
    // The workspace change queue serializes these calls on each ACP server.
    applyingChange = true;
    try {
      if (permissionScope) {
        checkPermissionRoot(cwd);
        const results = await reloadPermissions(permissionScope, tightening);
        if (results.some((result) => !result.ok || result.skipped.length > 0)) {
          throw new Error('Permission rules did not reach all live sessions.');
        }
        return;
      }
      const result = await reload({ cwd }, tightening);
      if (tightening && result.sessionsSkipped.length > 0) {
        throw new Error('The settings change did not reach all live sessions.');
      }
    } finally {
      applyingChange = false;
    }
  }

  return {
    initialize,
    reload,
    setPermissionRules,
    applySettingsChange,
    get applyingChange() {
      return applyingChange;
    },
  };
}
