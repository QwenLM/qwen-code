/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getJsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BundledGeneratedUiConfig } from '@qwen-code/qwen-code-core/config/generated-ui.js';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';

/** On by default; only an explicit `false` (or an invalid value) turns it off. */
export function isGeneratedUiSettingEnabled(value: unknown): boolean {
  return value === undefined || value === true;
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
  let directory = resolveBundleDir(import.meta.url);
  let assetsDir = join(directory, 'generated-ui');
  let entry = 'main.js';
  if (!existsSync(assetsDir)) {
    while (dirname(directory) !== directory) {
      if (
        existsSync(
          join(directory, 'integrations', 'generated-ui', 'package.json'),
        ) &&
        existsSync(join(directory, 'scripts', 'copy_bundle_assets.js'))
      ) {
        const productAssets = join(directory, 'dist', 'generated-ui');
        if (existsSync(productAssets)) {
          assetsDir = productAssets;
        } else {
          assetsDir = join(directory, 'integrations', 'generated-ui', 'dist');
          entry = 'bundled-main.js';
        }
        break;
      }
      directory = dirname(directory);
    }
  }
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
