/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { containsEnvReference } from '@qwen-code/qwen-code-core/config/workspace-env-references.js';
import { LoadedSettings, readSettingsSnapshot } from '../../config/settings.js';
import {
  computeSettingsPathsStamp,
  getLoadedSettingsFilesStamp,
} from '../../config/settings-files-stamp.js';

export interface WorkflowKeywordSettingReader {
  readEnabled(projectRoot: string, workspaceTrusted: boolean): boolean;
}

function hasEnvRefInWorkflowKeywordSetting(settings: LoadedSettings): boolean {
  for (const scope of [
    settings.system,
    settings.systemDefaults,
    settings.user,
    settings.workspace,
  ]) {
    if (
      containsEnvReference(
        scope?.originalSettings?.ui?.disableWorkflowKeywordTrigger,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Caches the effective `ui.disableWorkflowKeywordTrigger` setting keyed by the
 * stat stamp of the active settings files, avoiding a synchronous settings
 * disk read on every prompt turn when no settings file changed.
 */
export function createWorkflowKeywordSettingReader(
  settings: LoadedSettings,
  initialProjectRoot: string,
  initialWorkspaceTrusted: boolean,
): WorkflowKeywordSettingReader {
  const canStatStamp =
    typeof LoadedSettings === 'function' &&
    settings instanceof LoadedSettings &&
    Boolean(
      settings.system?.path &&
        settings.systemDefaults?.path &&
        settings.user?.path &&
        settings.workspace?.path,
    ) &&
    !hasEnvRefInWorkflowKeywordSetting(settings);

  const pathsForRoot = (root: string): string[] | undefined =>
    canStatStamp
      ? [
          settings.system.path,
          settings.systemDefaults.path,
          settings.user.path,
          new Storage(root).getWorkspaceSettingsPath(),
        ]
      : undefined;

  let cachedStamp: string | undefined;
  let cachedRoot = initialProjectRoot;
  let cachedTrusted = initialWorkspaceTrusted;
  let cachedEnabled =
    settings.merged.ui?.disableWorkflowKeywordTrigger !== true;

  if (
    canStatStamp &&
    initialProjectRoot.length > 0 &&
    settings.isTrusted === initialWorkspaceTrusted &&
    path.resolve(settings.workspace.path) ===
      path.resolve(new Storage(initialProjectRoot).getWorkspaceSettingsPath())
  ) {
    const initialPaths = pathsForRoot(initialProjectRoot);
    const stamp = initialPaths
      ? computeSettingsPathsStamp(initialPaths)
      : undefined;
    const recorded = getLoadedSettingsFilesStamp(settings);
    if (
      stamp !== undefined &&
      (!recorded.recorded || recorded.stamp === stamp)
    ) {
      cachedStamp = stamp;
    }
  }

  return {
    readEnabled(projectRoot: string, workspaceTrusted: boolean): boolean {
      const paths = pathsForRoot(projectRoot);
      const stamp = paths ? computeSettingsPathsStamp(paths) : undefined;
      if (
        stamp !== undefined &&
        stamp === cachedStamp &&
        projectRoot === cachedRoot &&
        workspaceTrusted === cachedTrusted
      ) {
        return cachedEnabled;
      }
      const liveSettings = readSettingsSnapshot(projectRoot, {
        environment: process.env,
        workspaceTrusted,
      });
      const enabled =
        liveSettings.merged.ui?.disableWorkflowKeywordTrigger !== true;
      cachedStamp = hasEnvRefInWorkflowKeywordSetting(liveSettings)
        ? undefined
        : stamp;
      cachedRoot = projectRoot;
      cachedTrusted = workspaceTrusted;
      cachedEnabled = enabled;
      return enabled;
    },
  };
}
