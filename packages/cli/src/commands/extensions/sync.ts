/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import {
  ExtensionManager,
  isExtensionCommittedWithWarningsError,
} from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import {
  resolveExtensionTelemetryProxy,
  resolveUsageStatisticsEnabled,
} from '@qwen-code/qwen-code-core/telemetry/config.js';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { loadSettings } from '../../config/settings.js';
import {
  requestConsentNonInteractive,
  requestConsentOrFail,
  requestChoicePluginNonInteractive,
} from './consent.js';
import {
  getCurrentLanguage,
  initializeI18n,
  resolveLanguageSetting,
  t,
} from '../../i18n/index.js';

interface SyncArgs {
  consent?: boolean;
}

export async function handleSync(args: SyncArgs = {}) {
  try {
    const workspaceDir = process.cwd();
    const settings = loadSettings(workspaceDir).merged;
    await initializeI18n(
      resolveLanguageSetting(settings.general?.language as string),
    );
    const isTrusted = isWorkspaceTrusted(settings).isTrusted === true;
    if (!isTrusted) {
      throw new Error(
        t(
          'Cannot sync workspace extensions in an untrusted workspace. Trust this folder first.',
        ),
      );
    }

    const requestConsent = args.consent
      ? () => Promise.resolve()
      : requestConsentOrFail.bind(null, requestConsentNonInteractive);

    const extensionManager = new ExtensionManager({
      workspaceDir,
      locale: getCurrentLanguage(),
      isWorkspaceTrusted: true,
      requestConsent,
      requestChoicePlugin: requestChoicePluginNonInteractive,
      usageStatisticsEnabled: resolveUsageStatisticsEnabled(
        settings.privacy?.usageStatisticsEnabled,
      ),
      proxy: resolveExtensionTelemetryProxy(settings.proxy),
    });

    const result = await extensionManager.syncWorkspaceExtensions({
      requestConsent,
    });

    for (const warning of result.warnings ?? []) {
      writeStderrLine(`Warning: ${warning.code}: ${warning.error}`);
    }

    if (result.installed.length === 0) {
      writeStdoutLine(
        result.alreadyPresent.length > 0
          ? t('All declared workspace extensions are already installed.')
          : result.disabledCount > 0
            ? t('No enabled workspace extensions require synchronization.')
            : t('No workspace extensions declared in .qwen/extensions.json.'),
      );
      return;
    }

    for (const ext of result.installed) {
      writeStdoutLine(
        t('Synced workspace extension "{{name}}" ({{version}}).', {
          name: ext.name,
          version: ext.version,
        }),
      );
    }
  } catch (error) {
    if (isExtensionCommittedWithWarningsError(error)) {
      writeStderrLine(`Warning: ${getErrorMessage(error)}`);
      return;
    }
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const syncCommand: CommandModule = {
  command: 'sync',
  describe: t(
    'Installs missing extensions declared in the current workspace .qwen/extensions.json.',
  ),
  builder: (yargs) =>
    yargs.option('consent', {
      describe: t(
        'Acknowledge the security risks of installing extensions and skip confirmation prompts.',
      ),
      type: 'boolean',
      default: false,
    }),
  handler: async (argv) => {
    await handleSync({
      consent: argv['consent'] as boolean | undefined,
    });
  },
};
