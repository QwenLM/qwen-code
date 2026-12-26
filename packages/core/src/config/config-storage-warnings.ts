/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import type { DebugLogger } from '../utils/debugLogger.js';

/**
 * Warns when a configured storage directory hides files that still live in
 * the legacy default location. Shared by plansDirectory and todosDirectory.
 */
export function addLegacyStorageLocationWarning(
  warnings: string[],
  debugLogger: DebugLogger,
  options: {
    configured: boolean;
    legacyDir: string;
    currentDir: string;
    extension: string;
    settingName: string;
    noun: string;
  },
): void {
  const { configured, legacyDir, currentDir, extension, settingName, noun } =
    options;
  function getStorageFileNames(
    dir: string,
    extension: string,
    noun: string,
  ): string[] {
    try {
      return fs.readdirSync(dir).filter((entry) => entry.endsWith(extension));
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return [];
      }
      if (code === 'EACCES' || code === 'EPERM') {
        const message = `Failed to read ${noun} directory ${dir}: ${
          err instanceof Error ? err.message : String(err)
        }`;
        warnings.push(message);
        debugLogger.warn(message, err);
        return [];
      }
      throw err;
    }
  }

  try {
    if (!configured) {
      return;
    }

    // The configured dir can coincide with the legacy one (cwd = $HOME). An
    // unreadable shared dir warns once here, and a readable one hides nothing.
    const legacyFiles = getStorageFileNames(legacyDir, extension, noun);
    if (legacyFiles.length === 0) {
      return;
    }

    const currentFiles = new Set(
      getStorageFileNames(currentDir, extension, noun),
    );
    const hiddenLegacyFiles = legacyFiles.filter(
      (fileName) => !currentFiles.has(fileName),
    );
    if (hiddenLegacyFiles.length === 0) {
      return;
    }

    warnings.push(
      `Warning: Saved ${noun} files exist at ${legacyDir}, but ` +
        `${settingName} is configured to use ${currentDir}. Move ` +
        `existing ${noun} files to ${currentDir} if you want to keep ` +
        `using them.`,
    );
  } catch (err: unknown) {
    const message = `Failed to check legacy ${noun} directory migration warning: ${
      err instanceof Error ? err.message : String(err)
    }`;
    warnings.push(message);
    debugLogger.warn(message, err);
  }
}
