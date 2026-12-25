/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getJsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { BundledGeneratedUiConfig } from '@qwen-code/qwen-code-core/config/generated-ui.js';
import { isTruthy } from '@qwen-code/qwen-code-core/utils/bareMode.js';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';
import { isWorkspaceSourcedEnvKey } from '@qwen-code/settings/config/environment.js';
import {
  expandsAgainstHome,
  isFullyQualifiedPath,
  readEnvironmentVariable,
} from '@qwen-code/settings/config/storage-paths-lite.js';

// Operator-scoped model environment: a project .env must not choose the
// usage model endpoint or inject its credentials.
export function generatedUiModelEnv(
  environment: Readonly<NodeJS.ProcessEnv>,
): Readonly<NodeJS.ProcessEnv> {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(environment).filter(
        ([key, value]) => value !== undefined && !isWorkspaceSourcedEnvKey(key),
      ),
    ),
  );
}

/** On by default; only an explicit `false` (or an invalid value) turns it off. */
export function isGeneratedUiSettingEnabled(value: unknown): boolean {
  return value === undefined || value === true;
}

export function isGeneratedUiRuntimeEnvironmentAllowed(
  environment: Readonly<NodeJS.ProcessEnv> | undefined,
  envFileReadFailed?: boolean,
): boolean {
  if (!environment || envFileReadFailed) return false;
  try {
    if (
      isTruthy(readEnvironmentVariable(environment, 'QWEN_CODE_SIMPLE')) ||
      isTruthy(readEnvironmentVariable(environment, 'QWEN_CODE_SAFE_MODE')) ||
      readEnvironmentVariable(environment, 'SANDBOX') ||
      !/^(?:0|false)?$/i.test(
        readEnvironmentVariable(environment, 'QWEN_SANDBOX')?.trim() ?? '',
      )
    )
      return false;
    return ![
      'QWEN_HOME',
      'QWEN_CODE_SYSTEM_SETTINGS_PATH',
      'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
    ].some((key) => {
      const value = readEnvironmentVariable(environment, key);
      if (!value || isFullyQualifiedPath(value)) return false;
      return !(key === 'QWEN_HOME' && expandsAgainstHome(value));
    });
  } catch {
    return false;
  }
}

export function resolveGeneratedUiAssets() {
  const directory = resolveBundleDir(import.meta.url);
  const installed = {
    assetsDir: join(directory, 'generated-ui'),
    entry: 'main.js',
  };
  // Only a source checkout may fall back to repository assets. An incomplete
  // installed bundle must not discover another App in an ancestor directory.
  const root = directory.replace(
    /[/\\]packages[/\\](?:serve|cli)[/\\](?:dist[/\\])?(?:src[/\\])?(?:support[/\\])?config$/,
    '',
  );
  if (!root || root === directory || existsSync(installed.assetsDir))
    return installed;
  const source = join(root, 'integrations', 'generated-ui');
  if (
    !existsSync(join(source, 'package.json')) ||
    !existsSync(join(root, 'scripts', 'copy_bundle_assets.js'))
  )
    return installed;
  const product = join(root, 'dist', 'generated-ui');
  return existsSync(product)
    ? { assetsDir: product, entry: 'main.js' }
    : { assetsDir: join(source, 'dist'), entry: 'bundled-main.js' };
}

export function prepareBundledGeneratedUi(
  value: unknown,
  supported: boolean,
): BundledGeneratedUiConfig {
  if (!isGeneratedUiSettingEnabled(value)) return { enabled: false };
  const requested = value === true ? { explicit: true } : {};
  if (!supported) {
    return {
      enabled: true,
      unavailableReason: 'unsupported-runtime',
      ...requested,
    };
  }
  const { assetsDir, entry } = resolveGeneratedUiAssets();
  const required = [
    entry,
    'app.html',
    join('skills', 'generated-ui', 'SKILL.md'),
    'THIRD_PARTY_NOTICES.txt',
  ];
  if (
    !required.every((file) => {
      try {
        return statSync(join(assetsDir, file)).isFile();
      } catch {
        return false;
      }
    })
  ) {
    return { enabled: true, unavailableReason: 'assets-missing', ...requested };
  }
  return {
    enabled: true,
    ...requested,
    skillsDir: join(assetsDir, 'skills'),
    server: {
      command: getJsInterpreterCommand(import.meta.url).command,
      args: [join(assetsDir, entry)],
      // Pin cwd to the bundled asset directory so populateMcpServerCommand does
      // not stamp each session's worktree cwd and defeat MCP transport pooling.
      cwd: assetsDir,
      includeTools: ['generated_ui_show'],
      trust: false,
      // Declared up front: the model should see the view as an option when it
      // decides how to answer, not only after searching for deferred tools.
      alwaysLoadTools: true,
      // When the CLI itself is the Electron binary launched by an IDE
      // companion, the ACP launch scrubs ELECTRON_RUN_AS_NODE from the
      // inherited environment (#16063): without it this child starts the
      // VS Code GUI, which opens the entry file in an editor.
      ...(process.versions['electron']
        ? { env: { ELECTRON_RUN_AS_NODE: '1' } }
        : {}),
    },
  };
}
