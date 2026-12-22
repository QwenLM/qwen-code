/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as os from 'node:os';
import * as path from 'node:path';
import type {
  GlobalSettingsLayersSnapshot,
  LoadedSettings,
} from '@qwen-code/settings/config/settings.js';
import {
  expandsAgainstHome,
  resolveConfigPathLite,
} from '@qwen-code/settings/config/storage-paths-lite.js';

export function resolveSessionRuntimeBaseDir(
  workspace: string,
  settingsDir: string | undefined,
  effectiveEnv: Readonly<NodeJS.ProcessEnv>,
): string {
  const runtimeDir = effectiveEnv['QWEN_RUNTIME_DIR'];
  if (runtimeDir) {
    return path.resolve(resolveConfigPathLite(runtimeDir));
  }
  if (settingsDir) {
    return path.resolve(
      workspace,
      resolveConfigPathLite(settingsDir, workspace),
    );
  }
  const qwenHome = effectiveEnv['QWEN_HOME'];
  if (qwenHome) {
    return path.resolve(resolveConfigPathLite(qwenHome));
  }
  return path.join(os.homedir() || os.tmpdir(), '.qwen');
}

export function resolvePersistedHistoryRuntimeBaseDir(
  workspace: string,
  globalSettings: GlobalSettingsLayersSnapshot | LoadedSettings | undefined,
  env: Readonly<NodeJS.ProcessEnv>,
): string | undefined {
  if (env['QWEN_RUNTIME_DIR']) {
    return resolveSessionRuntimeBaseDir(workspace, undefined, env);
  }
  const configuredDir: unknown =
    globalSettings?.system?.settings?.advanced?.runtimeOutputDir ??
    globalSettings?.user?.settings?.advanced?.runtimeOutputDir ??
    globalSettings?.systemDefaults?.settings?.advanced?.runtimeOutputDir;
  if (configuredDir !== undefined && configuredDir !== '') {
    if (typeof configuredDir !== 'string') return undefined;
    const workspaceIndependent =
      expandsAgainstHome(configuredDir) ||
      (process.platform === 'win32'
        ? /^[a-zA-Z]:[\\/]/.test(configuredDir) ||
          configuredDir.startsWith('\\\\')
        : path.isAbsolute(configuredDir));
    if (!workspaceIndependent) return undefined;
  }
  return resolveSessionRuntimeBaseDir(workspace, configuredDir, env);
}
