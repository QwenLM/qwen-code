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
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { AcpServerParams } from '@qwen-code/cli/acp';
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
import { asWireRecord } from '../child-protocol.js';
import { isWorkspaceSettingsActive, readSettingsObject } from './language.js';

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

  async function applySettingsChange(cwd: string, tightening: boolean) {
    // The workspace change queue serializes these calls on each ACP server.
    applyingChange = true;
    try {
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
    applySettingsChange,
    get applyingChange() {
      return applyingChange;
    },
  };
}
