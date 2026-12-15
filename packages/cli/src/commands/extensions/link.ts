/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { CommandModule } from 'yargs';
import type {
  ExtensionManager,
  ExtensionInstallMetadata,
} from '@qwen-code/qwen-code-core';
import { isExtensionCommittedWithWarningsError } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import { getErrorMessage } from '../../utils/errors.js';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  requestConsentNonInteractive,
  requestConsentOrFail,
} from './consent.js';
import { getExtensionManager } from './utils.js';
import { t } from '../../i18n/index.js';

interface InstallArgs {
  path: string;
  scope?: string;
  localOnly?: boolean;
}

function saveLinkScope(manager: ExtensionManager, name: string): void {
  try {
    manager.setExtensionScope(name, 'user');
  } catch (error) {
    writeStderrLine(
      `Warning: Extension linked, but failed to save scope preference: ${getErrorMessage(error)}`,
    );
  }
}

export async function handleLink(args: InstallArgs) {
  const isWorkspaceScope =
    args.scope === 'workspace' || args.scope === 'project';
  let extensionManager: ExtensionManager | undefined;
  try {
    const installMetadata: ExtensionInstallMetadata = {
      source: args.path,
      type: 'link',
    };
    const workspaceDir = process.cwd();
    extensionManager = await getExtensionManager();

    const extension = await extensionManager.installExtension(
      installMetadata,
      requestConsentOrFail.bind(null, requestConsentNonInteractive),
      undefined,
      workspaceDir,
      undefined,
      isWorkspaceScope
        ? {
            scope: 'workspace',
            workspacePath: workspaceDir,
            versioned: true,
            declarationOwned: !args.localOnly,
          }
        : { scope: 'user' },
    );
    if (!extension) {
      writeStdoutLine(t('Link extension failed to install.'));
      return;
    }
    if (args.scope && !isWorkspaceScope) {
      saveLinkScope(extensionManager, extension.name);
    }
    writeStdoutLine(
      isWorkspaceScope
        ? t(
            'Extension "{{name}}" linked successfully and enabled for the current workspace.',
            { name: extension.name },
          )
        : t('Extension "{{name}}" linked successfully and enabled.', {
            name: extension.name,
          }),
    );
  } catch (error) {
    if (isExtensionCommittedWithWarningsError(error)) {
      if (args.scope && !isWorkspaceScope && extensionManager) {
        saveLinkScope(extensionManager, error.identity.name);
      }
      writeStderrLine(`Warning: ${getErrorMessage(error)}`);
      return;
    }
    writeStderrLine(getErrorMessage(error));
    process.exit(1);
  }
}

export const linkCommand: CommandModule = {
  command: 'link <path>',
  describe: t(
    'Links an extension from a local path. Updates made to the local path will always be reflected.',
  ),
  builder: (yargs) =>
    yargs
      .positional('path', {
        describe: t('The name of the extension to link.'),
        type: 'string',
      })
      .option('scope', {
        describe: t(
          'The scope to link the extension in: "user" (global, default) or "workspace" (current workspace only).',
        ),
        type: 'string',
        choices: ['user', 'project', 'workspace'],
      })
      .option('local-only', {
        describe: t(
          'Keep a workspace-scoped link host-local in state.json instead of writing .qwen/extensions.json.',
        ),
        type: 'boolean',
        default: false,
      })
      .check((_) => true),
  handler: async (argv) => {
    await handleLink({
      path: argv['path'] as string,
      scope: argv['scope'] as string | undefined,
      localOnly: argv['local-only'] as boolean | undefined,
    });
  },
};
