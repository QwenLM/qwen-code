/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function managedExtensionEnvironment(
  inherited: NodeJS.ProcessEnv,
  directory: string,
  extension: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of [
    'PATH',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TZ',
    'TMPDIR',
    'TMP',
    'TEMP',
  ]) {
    const value = inherited[key];
    if (value !== undefined) environment[key] = value;
  }
  return {
    ...environment,
    HOME: directory,
    USERPROFILE: directory,
    ...extension,
    // Package assets are immutable. Python imports must not add __pycache__
    // entries that invalidate the package before the next tool invocation, so
    // this name is reserved and every call site is pinned to `1`.
    PYTHONDONTWRITEBYTECODE: '1',
  };
}
