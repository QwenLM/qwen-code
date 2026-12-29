/**
 * @license
 * Copyright 2026 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LoadedSettings } from '../config/settings.js';
import { writeStderrLine } from '../utils/stdioHelpers.js';

const UPDATE_CHECK_FAILED_MESSAGE =
  'Failed to check for updates ({{reason}}). Please check your network or registry configuration.';
const UPDATE_FAILED_MESSAGE =
  'Automatic update failed. Please try updating manually.';
const UPDATE_FAILED_WITH_ERROR_MESSAGE =
  'Automatic update failed: {{error}}. Re-run the installer to update manually.';

export async function updateBeforeRelaunch(
  settings: LoadedSettings,
  projectRoot: string,
  relaunchOnFailure: boolean,
): Promise<boolean> {
  // The identity fallback must still substitute params: it serves the catch
  // below when one of the dynamic imports (including i18n itself) failed, and
  // printing the raw `{{error}}` template would hide the very failure the
  // message exists to surface.
  let translate: (key: string, params?: Record<string, string>) => string = (
    message,
    params,
  ) =>
    params
      ? message.replace(
          /\{\{(\w+)\}\}/g,
          (token, name: string) => params[name] ?? token,
        )
      : message;
  try {
    const [
      { checkForUpdatesDetailed, describeUpdateCheckFailure },
      { handleAutoUpdate },
      { getInstallationInfo },
      { performStandaloneUpdate },
      { t },
    ] = await Promise.all([
      import('./utils/updateCheck.js'),
      import('./handleAutoUpdate.js'),
      import('../utils/installationInfo.js'),
      import('./standalone-update.js'),
      import('../i18n/index.js'),
    ]);
    translate = t;
    const result = await checkForUpdatesDetailed();

    if (result.status === 'update') {
      writeStderrLine(result.info.message);
      const installationInfo = getInstallationInfo(projectRoot, true);
      if (installationInfo.isStandalone && installationInfo.standaloneDir) {
        const standaloneResult = result.info.update.releaseTag
          ? await performStandaloneUpdate(
              installationInfo.standaloneDir,
              result.info.update.latest,
              { releaseTag: result.info.update.releaseTag },
            )
          : await performStandaloneUpdate(
              installationInfo.standaloneDir,
              result.info.update.latest,
            );
        writeStderrLine(
          t(
            standaloneResult === 'deferred'
              ? 'Update downloaded. It will be applied after you exit this session.'
              : 'Update successful! The new version will be used on your next run.',
          ),
        );
        return standaloneResult !== 'deferred';
      }
      if (!installationInfo.updateCommand) {
        writeStderrLine(
          installationInfo.updateMessage ??
            t('Manual update required. Please reinstall Qwen Code.'),
        );
        return relaunchOnFailure;
      }
      const success = await handleAutoUpdate(
        result.info,
        settings,
        projectRoot,
      );
      writeStderrLine(
        t(
          success
            ? 'Update successful! The new version will be used on your next run.'
            : UPDATE_FAILED_MESSAGE,
        ),
      );
      return success || relaunchOnFailure;
    } else if (result.status === 'error') {
      writeStderrLine(
        t(UPDATE_CHECK_FAILED_MESSAGE, {
          reason: describeUpdateCheckFailure(result.error),
        }),
      );
    }
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'QWEN_UPDATE_IN_PROGRESS'
    ) {
      writeStderrLine(
        translate(
          'An update is already in progress. Restart Qwen Code when it finishes.',
        ),
      );
      return false;
    }
    writeStderrLine(
      translate(UPDATE_FAILED_WITH_ERROR_MESSAGE, {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
  return relaunchOnFailure;
}
