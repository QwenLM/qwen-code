/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { ExtensionManager } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import {
  resolveExtensionTelemetryProxy,
  resolveUsageStatisticsEnabled,
} from '@qwen-code/qwen-code-core/telemetry/config.js';
import {
  requestConsentNonInteractive,
  requestConsentOrFail,
} from './consent.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { loadSettings } from '../../config/settings.js';
import {
  t,
  getCurrentLanguage,
  initializeI18n,
  resolveLanguageSetting,
} from '../../i18n/index.js';

interface UninstallArgs {
  name: string; // can be extension name or source URL.
  slot?: string;
}

export async function handleUninstall(args: UninstallArgs) {
  try {
    const workspaceDir = process.cwd();
    const settings = loadSettings(workspaceDir).merged;
    await initializeI18n(
      resolveLanguageSetting(settings.general?.language as string),
    );
    const extensionManager = new ExtensionManager({
      workspaceDir,
      locale: getCurrentLanguage(),
      requestConsent: requestConsentOrFail.bind(
        null,
        requestConsentNonInteractive,
      ),
      isWorkspaceTrusted: isWorkspaceTrusted(settings).isTrusted === true,
      usageStatisticsEnabled: resolveUsageStatisticsEnabled(
        settings.privacy?.usageStatisticsEnabled,
      ),
      proxy: resolveExtensionTelemetryProxy(settings.proxy),
    });
    await extensionManager.refreshCache();
    let result;
    if (args.slot !== undefined) {
      const identifier = args.name.toLowerCase();
      const selector = args.slot.toLowerCase();
      const matches = extensionManager.getAllLoadedExtensions().filter(
        (ext) =>
          (selector === 'primary'
            ? !ext.versionSlot
            : ext.versionSlot?.toLowerCase() === selector) &&
          // Extension names match case-insensitively; install sources are
          // paths/URLs that can differ only by case, so compare them exactly.
          (ext.name.toLowerCase() === identifier ||
            ext.installMetadata?.source === args.name),
      );
      if (matches.length === 0) {
        throw new Error(
          t('Extension "{{name}}" matching slot "{{slot}}" not found.', {
            name: args.name,
            slot: args.slot,
          }),
        );
      }
      if (matches.length > 1) {
        throw new Error(
          t(
            'Multiple extensions match "{{name}}" and slot "{{slot}}". Use the extension name.',
            {
              name: args.name,
              slot: args.slot,
            },
          ),
        );
      }
      result = await extensionManager.uninstallExtensionById(
        matches[0]!.id,
        false,
      );
    } else {
      result = await extensionManager.uninstallExtension(args.name, false);
    }
    writeStdoutLine(
      t('Extension "{{name}}" successfully uninstalled.', { name: args.name }),
    );
    for (const warning of result.warnings ?? []) {
      writeStderrLine(`${warning.code}: ${warning.error}`);
    }
  } catch (error) {
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const uninstallCommand: CommandModule = {
  command: 'uninstall <name>',
  describe: t('Uninstalls an extension.'),
  builder: (yargs) =>
    yargs
      .positional('name', {
        describe: t('The name or source path of the extension to uninstall.'),
        type: 'string',
      })
      .option('slot', {
        describe: t(
          'Version slot shown by extensions list --all, or "primary" for the global install.',
        ),
        type: 'string',
        requiresArg: true,
      })
      .check((argv) => {
        if (!argv.name) {
          throw new Error(
            t(
              'Please include the name of the extension to uninstall as a positional argument.',
            ),
          );
        }
        return true;
      }),
  handler: async (argv) => {
    await handleUninstall({
      name: argv['name'] as string,
      slot: argv['slot'] as string | undefined,
    });
  },
};
