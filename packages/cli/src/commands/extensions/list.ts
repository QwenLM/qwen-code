/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { extensionToOutputString, getExtensionManager } from './utils.js';
import { t, initializeI18n, resolveLanguageSetting } from '../../i18n/index.js';
import { loadSettings } from '../../config/settings.js';

interface ListArgs {
  all?: boolean;
}

export async function handleList(args: ListArgs = {}) {
  try {
    const settings = loadSettings();
    await initializeI18n(
      resolveLanguageSetting(settings.merged.general?.language as string),
    );
    const extensionManager = await getExtensionManager();
    const allExtensions = extensionManager.getAllLoadedExtensions();
    const diagnostics =
      extensionManager.getWorkspaceExtensionDiagnostics?.() ?? [];

    if (
      (!allExtensions || allExtensions.length === 0) &&
      diagnostics.length === 0
    ) {
      writeStdoutLine(t('No extensions installed.'));
      return;
    }

    const cwd = process.cwd();
    const extensions = args.all
      ? allExtensions
      : allExtensions.filter(
          (extension) => !extension.versionSlot || extension.isActive,
        );

    if (extensions.length === 0 && diagnostics.length === 0) {
      writeStdoutLine(
        t(
          'No extensions active in this workspace. Use --all to see all installed versions.',
        ),
      );
      return;
    }

    const snapshot =
      args.all && extensions.some((extension) => extension.versionSlot)
        ? await extensionManager.getExtensionStoreSnapshot?.()
        : undefined;

    if (extensions.length > 0) {
      writeStdoutLine(
        extensions
          .map((extension) => {
            const boundWorkspaces =
              extension.versionSlot && snapshot
                ? Object.keys(
                    snapshot.extensions[extension.id]?.workspaceOverrides ?? {},
                  )
                : undefined;
            return extensionToOutputString(
              extension,
              extensionManager,
              cwd,
              false,
              boundWorkspaces,
            );
          })
          .join('\n\n'),
      );
    }

    if (diagnostics.length > 0) {
      if (extensions.length > 0) writeStdoutLine('');
      for (const diagnostic of diagnostics) {
        writeStdoutLine(`! ${diagnostic.message}`);
      }
    }
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const listCommand: CommandModule = {
  command: 'list',
  describe: t('Lists installed extensions.'),
  builder: (yargs) =>
    yargs.option('all', {
      describe: t(
        'Include versioned extensions bound only to other workspaces.',
      ),
      type: 'boolean',
      default: false,
    }),
  handler: async (argv) => {
    await handleList({
      all: argv['all'] as boolean | undefined,
    });
  },
};
