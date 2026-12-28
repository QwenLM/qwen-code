/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export function statPathStamp(targetPath: string): string | undefined {
  try {
    const st = fs.statSync(targetPath, { bigint: true });
    if (typeof st.ctimeNs !== 'bigint') {
      return undefined;
    }
    return `${st.isDirectory() ? 'd' : 'f'}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 'missing';
    }
    return undefined;
  }
}

export function computeSettingsPathsStamp(
  paths: readonly string[],
): string | undefined {
  const parts: string[] = [];
  for (const filePath of paths) {
    const stamp = statPathStamp(filePath);
    if (stamp === undefined) {
      return undefined;
    }
    parts.push(`${path.resolve(filePath)}=${stamp}`);
  }
  return parts.join('|');
}

const loadedSettingsStamps = new WeakMap<object, string | undefined>();

export function recordLoadedSettingsFilesStamp(
  settings: object,
  stamp: string | undefined,
): void {
  loadedSettingsStamps.set(settings, stamp);
}

export function getLoadedSettingsFilesStamp(settings: object): {
  recorded: boolean;
  stamp: string | undefined;
} {
  return {
    recorded: loadedSettingsStamps.has(settings),
    stamp: loadedSettingsStamps.get(settings),
  };
}
