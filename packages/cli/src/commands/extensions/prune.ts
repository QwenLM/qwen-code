/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { getExtensionManager } from './utils.js';
import { t } from '../../i18n/index.js';

interface PruneArgs {
  dryRun?: boolean;
  missingWorkspaces?: boolean;
}

export async function handlePrune(args: PruneArgs = {}) {
  try {
    const extensionManager = await getExtensionManager();
    const result = await extensionManager.pruneUnusedVersions({
      dryRun: args.dryRun === true,
      ...(args.missingWorkspaces ? { pruneMissingWorkspaces: true } : {}),
    });
    for (const warning of result.warnings ?? []) {
      writeStderrLine(`${warning.code}: ${warning.error}`);
    }
    if (result.pruned.length === 0 && result.removedWorkspaceRefs === 0) {
      writeStdoutLine(t('No unused extension versions to prune.'));
      return;
    }
    if (result.removedWorkspaceRefs > 0) {
      const count = String(result.removedWorkspaceRefs);
      writeStdoutLine(
        args.dryRun
          ? t('Would prune {{count}} stale workspace reference(s).', { count })
          : t('Pruned {{count}} stale workspace reference(s).', { count }),
      );
    }
    for (const item of result.pruned) {
      const params = {
        name: item.name,
        slot: item.versionSlot,
        directory: item.directory,
      };
      writeStdoutLine(
        args.dryRun
          ? t('Would prune {{name}} ({{slot}}) at {{directory}}', params)
          : t('Pruned {{name}} ({{slot}}) at {{directory}}', params),
      );
    }
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const pruneCommand: CommandModule = {
  command: 'prune',
  describe: t('Removes unreferenced versioned extensions.'),
  builder: (yargs) =>
    yargs
      .option('dry-run', {
        describe: t(
          'Show what would be pruned without modifying disk or store state.',
        ),
        type: 'boolean',
        default: false,
      })
      .option('missing-workspaces', {
        describe: t(
          'Drop version bindings whose workspace directory no longer exists on disk before pruning.',
        ),
        type: 'boolean',
        default: false,
      }),
  handler: async (argv) => {
    await handlePrune({
      dryRun: argv['dryRun'] as boolean | undefined,
      missingWorkspaces: argv['missingWorkspaces'] as boolean | undefined,
    });
  },
};
