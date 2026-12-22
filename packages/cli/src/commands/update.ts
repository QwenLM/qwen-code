/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { commandMetadata } from './command-metadata.js';
import type { CommandModule } from 'yargs';
import { initializeI18n, resolveLanguageSetting, t } from '../i18n/index.js';

interface UpdateArgs {
  targetVersion?: string;
}

/** Longest rejected --target-version value echoed to stderr. */
const UPDATE_ERROR_ECHO_LIMIT = 500;

/**
 * Longest updater failure echoed to stderr. The updater's own rollback
 * failure carries a manual-recovery command, so the argv-sized bound above
 * would cut off the only actionable part of the message.
 */
const UPDATE_FAILURE_ECHO_LIMIT = 4096;

export const updateCommand: CommandModule<object, UpdateArgs> = {
  ...commandMetadata.update,
  get describe() {
    return t(commandMetadata.update.describe);
  },
  builder: (yargs) =>
    yargs.option('target-version', {
      type: 'string',
      requiresArg: true,
      description: t('Install an exact version without querying npm'),
    }),
  handler: async (argv) => {
    const [
      { loadSettings },
      { checkForUpdatesDetailed, describeUpdateCheckFailure },
      installationInfoModule,
      standaloneUpdate,
      { parseAotPreviewTag },
      stdioHelpers,
      { updateEventEmitter },
      { stripAnsiAndControl },
    ] = await Promise.all([
      import('../config/settings.js'),
      import('../ui/utils/updateCheck.js'),
      import('../utils/installationInfo.js'),
      import('../ui/standalone-update.js'),
      import('@qwen-code/serve/support/utils/aot-preview-release.js'),
      import('../utils/stdioHelpers.js'),
      import('../utils/updateEventEmitter.js'),
      import('@qwen-code/qwen-code-core/utils/textUtils.js'),
    ]);

    const { formatUpdateInstructions, getInstallationInfo } =
      installationInfoModule;
    const { performStandaloneUpdate, normalizeVersion } = standaloneUpdate;
    const { writeStdoutLine, writeStderrLine } = stdioHelpers;

    // Echoed text is untrusted: the rejected flag is raw argv, and the
    // updater's rollback message can carry mirror or filesystem text.
    // Collapse whitespace, strip terminal escapes, control and Unicode
    // format characters, then bound the length. Truncation runs after
    // stripping, so a cut cannot leave an escape sequence's tail behind.
    const sanitizeUpdateEcho = (text: string, limit: number): string => {
      const clean = stripAnsiAndControl(text.replace(/\s+/g, ' '))
        .replace(/\p{Cf}/gu, '')
        .trim();
      return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
    };

    const cwd = process.cwd();
    const settings = loadSettings(cwd, false);
    await initializeI18n(
      resolveLanguageSetting(settings.merged.general?.language as string),
    );

    let targetVersion: string;
    let releaseTag: string | undefined;
    if (argv.targetVersion !== undefined) {
      const parsedAotTag = parseAotPreviewTag(argv.targetVersion);
      if (parsedAotTag) {
        targetVersion = parsedAotTag.version;
        releaseTag = parsedAotTag.tag;
      } else {
        try {
          targetVersion = normalizeVersion(argv.targetVersion).slice(1);
        } catch (err) {
          const reason = sanitizeUpdateEcho(
            err instanceof Error ? err.message : String(err),
            UPDATE_ERROR_ECHO_LIMIT,
          );
          writeStderrLine(t('Update failed: {{error}}', { error: reason }));
          process.exitCode = 1;
          return;
        }
      }
    } else {
      const updateCheck = await checkForUpdatesDetailed();

      if (updateCheck.status === 'up-to-date') {
        writeStdoutLine(
          t('Qwen Code {{version}} is up to date!', {
            version: updateCheck.currentVersion,
          }),
        );
        return;
      }

      if (updateCheck.status === 'error') {
        writeStderrLine(
          t(
            'Failed to check for updates ({{reason}}). Please check your network or registry configuration.',
            { reason: describeUpdateCheckFailure(updateCheck.error) },
          ),
        );
        process.exitCode = 1;
        return;
      }

      if (updateCheck.status === 'skipped') {
        writeStderrLine(
          t('Unable to check for updates: {{reason}}', {
            reason: updateCheck.reason,
          }),
        );
        process.exitCode = 1;
        return;
      }

      targetVersion = updateCheck.info.update.latest;
      releaseTag = updateCheck.info.update.releaseTag;
      writeStdoutLine(updateCheck.info.message);
    }

    const installationInfo = getInstallationInfo(cwd, true);

    if (installationInfo.isStandalone && installationInfo.standaloneDir) {
      const handleUpdateInfo = (data: { message: string }) => {
        writeStdoutLine(data.message);
      };
      updateEventEmitter.on('update-info', handleUpdateInfo);
      try {
        writeStdoutLine(t('Downloading update...'));
        const result = releaseTag
          ? await performStandaloneUpdate(
              installationInfo.standaloneDir,
              targetVersion,
              { releaseTag },
            )
          : await performStandaloneUpdate(
              installationInfo.standaloneDir,
              targetVersion,
            );
        if (result === 'done') {
          writeStdoutLine(
            t(
              'Update successful! The new version will be used on your next run.',
            ),
          );
        } else {
          writeStdoutLine(
            t(
              'Update downloaded. It will be applied after you exit this session.',
            ),
          );
        }
      } catch (err) {
        writeStderrLine(
          t('Update failed: {{error}}', {
            error: sanitizeUpdateEcho(
              err instanceof Error ? err.message : String(err),
              UPDATE_FAILURE_ECHO_LIMIT,
            ),
          }),
        );
        process.exitCode = 1;
      } finally {
        updateEventEmitter.off('update-info', handleUpdateInfo);
      }
      return;
    }

    if (argv.targetVersion !== undefined) {
      writeStderrLine(
        t(
          'Exact-version updates require a standalone installation. Install version {{version}} manually using your installation method.',
          { version: targetVersion },
        ),
      );
      process.exitCode = 1;
      return;
    }

    for (const line of formatUpdateInstructions(
      installationInfo,
      targetVersion,
    )) {
      writeStdoutLine(t(line));
    }
  },
};
