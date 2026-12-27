/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';

import type { ExtensionScope } from '@qwen-code/qwen-code-core';
import {
  ExtensionManager,
  isExtensionCommittedWithWarningsError,
} from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { parseInstallSource } from '@qwen-code/qwen-code-core/extension/marketplace.js';
import {
  resolveExtensionTelemetryProxy,
  resolveUsageStatisticsEnabled,
} from '@qwen-code/qwen-code-core/telemetry/config.js';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { isWorkspaceTrusted } from '../../config/trustedFolders.js';
import { loadSettings } from '../../config/settings.js';
import {
  requestConsentOrFail,
  requestConsentNonInteractive,
  requestChoicePluginNonInteractive,
} from './consent.js';
import { t, getCurrentLanguage } from '../../i18n/index.js';

interface InstallArgs {
  source: string;
  ref?: string;
  autoUpdate?: boolean;
  allowPreRelease?: boolean;
  consent?: boolean;
  registry?: string;
  scope?: string;
  localOnly?: boolean;
}

// "workspace" is accepted as an alias of "project" to match enable/disable.
function normalizeScope(scope: string | undefined): ExtensionScope {
  return scope === 'project' || scope === 'workspace' ? 'project' : 'user';
}

export async function handleInstall(args: InstallArgs) {
  const scope = normalizeScope(args.scope);
  let extensionManager: ExtensionManager | undefined;
  try {
    const installMetadata = await parseInstallSource(args.source);

    if (args.autoUpdate && scope === 'project') {
      throw new Error(
        t(
          '--auto-update is not applicable to project-scope installs; reinstall without --auto-update to move this workspace to a new version.',
        ),
      );
    }

    if (
      installMetadata.type !== 'git' &&
      installMetadata.type !== 'github-release' &&
      installMetadata.type !== 'npm' &&
      installMetadata.type !== 'archive-url'
    ) {
      if (args.ref || args.autoUpdate) {
        throw new Error(
          t(
            '--ref and --auto-update are not applicable for marketplace extensions.',
          ),
        );
      }
    }

    if (
      (installMetadata.type === 'npm' ||
        installMetadata.type === 'archive-url') &&
      args.ref
    ) {
      throw new Error(
        t(
          installMetadata.type === 'npm'
            ? '--ref is not applicable for npm extensions. Use @version suffix instead (e.g. @scope/package@1.2.0).'
            : '--ref is not applicable for archive URL extensions.',
        ),
      );
    }

    if (installMetadata.type !== 'npm' && args.registry) {
      throw new Error(t('--registry is only applicable for npm extensions.'));
    }

    if (installMetadata.type === 'npm' && args.registry) {
      installMetadata.registryUrl = args.registry;
    }

    const requestConsent = args.consent
      ? () => Promise.resolve()
      : requestConsentOrFail.bind(null, requestConsentNonInteractive);
    const workspaceDir = process.cwd();
    const settings = loadSettings(workspaceDir).merged;
    extensionManager = new ExtensionManager({
      workspaceDir,
      locale: getCurrentLanguage(),
      isWorkspaceTrusted: isWorkspaceTrusted(settings).isTrusted === true,
      requestConsent,
      requestChoicePlugin: requestChoicePluginNonInteractive,
      usageStatisticsEnabled: resolveUsageStatisticsEnabled(
        settings.privacy?.usageStatisticsEnabled,
      ),
      proxy: resolveExtensionTelemetryProxy(settings.proxy),
    });
    await extensionManager.refreshCache();

    const extension = await extensionManager.installExtension(
      {
        ...installMetadata,
        ref: args.ref,
        autoUpdate: args.autoUpdate,
        allowPreRelease: args.allowPreRelease,
      },
      requestConsent,
      undefined,
      workspaceDir,
      undefined,
      scope === 'project'
        ? {
            scope: 'workspace',
            workspacePath: workspaceDir,
            versioned: true,
            declarationOwned: !args.localOnly,
          }
        : { scope: 'user' },
    );
    if (args.scope && scope === 'user') {
      try {
        extensionManager.setExtensionScope(extension.name, scope);
      } catch (scopeError) {
        writeStderrLine(
          `Warning: Extension installed, but failed to save scope preference: ${getErrorMessage(scopeError)}`,
        );
      }
    }
    writeStdoutLine(
      scope === 'project'
        ? t(
            'Extension "{{name}}" installed successfully and enabled for the current workspace.',
            { name: extension.name },
          )
        : t('Extension "{{name}}" installed successfully and enabled.', {
            name: extension.name,
          }),
    );
  } catch (error) {
    if (isExtensionCommittedWithWarningsError(error)) {
      if (args.scope && scope === 'user' && extensionManager) {
        try {
          extensionManager.setExtensionScope(error.identity.name, scope);
        } catch (scopeError) {
          writeStderrLine(
            `Warning: Extension installed, but failed to save scope preference: ${getErrorMessage(scopeError)}`,
          );
        }
      }
      writeStderrLine(`Warning: ${getErrorMessage(error)}`);
      return;
    }
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const installCommand: CommandModule = {
  command: 'install <source>',
  describe: t(
    'Installs an extension from a git repository URL, local path or archive, archive URL, npm package (name or @scope/name), or claude marketplace (marketplace-url:plugin-name).',
  ),
  builder: (yargs) =>
    yargs
      .positional('source', {
        describe: t(
          'The github URL, local path or archive, archive URL, or marketplace source (marketplace-url:plugin-name) of the extension to install.',
        ),
        type: 'string',
        demandOption: true,
      })
      .option('ref', {
        describe: t('The git ref to install from.'),
        type: 'string',
      })
      .option('auto-update', {
        describe: t('Enable auto-update for this extension.'),
        type: 'boolean',
      })
      .option('pre-release', {
        describe: t('Enable pre-release versions for this extension.'),
        type: 'boolean',
      })
      .option('registry', {
        describe: t('Custom npm registry URL (only for npm extensions).'),
        type: 'string',
      })
      .option('consent', {
        describe: t(
          'Acknowledge the security risks of installing an extension and skip the confirmation prompt.',
        ),
        type: 'boolean',
        default: false,
      })
      .option('scope', {
        describe: t(
          'The scope to install the extension in: "user" (global, default) or "project" (current workspace only).',
        ),
        type: 'string',
        choices: ['user', 'project', 'workspace'],
      })
      .option('local-only', {
        describe: t(
          'Keep a workspace-scoped install host-local in state.json instead of writing .qwen/extensions.json.',
        ),
        type: 'boolean',
        default: false,
      })
      .check((argv) => {
        if (!argv.source) {
          throw new Error(t('The source argument must be provided.'));
        }
        return true;
      }),
  handler: async (argv) => {
    await handleInstall({
      source: argv['source'] as string,
      ref: argv['ref'] as string | undefined,
      autoUpdate: argv['auto-update'] as boolean | undefined,
      allowPreRelease: argv['pre-release'] as boolean | undefined,
      consent: argv['consent'] as boolean | undefined,
      registry: argv['registry'] as string | undefined,
      scope: argv['scope'] as string | undefined,
      localOnly: argv['local-only'] as boolean | undefined,
    });
  },
};
