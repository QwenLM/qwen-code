/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Node uses the lexicographically first casing of a Windows variable
// when passing an environment object to a child.
export function windowsEnv(
  env: NodeJS.ProcessEnv,
  name: 'PATH' | 'PATHEXT' | 'NODE_PATH',
): string | undefined {
  const key = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === name);
  return key ? env[key] : undefined;
}

// Keep semicolons inside quoted directories. Callers decide whether
// relative entries and extensionless files are permitted.
export function windowsPathDirs(searchPath: string): string[] {
  const dirs: string[] = [];
  for (const [, entry] of searchPath.matchAll(
    /(?:^|;)\s*((?:"[^"]*"|'[^']*')[^;]*|[^;]+)/g,
  )) {
    const dir = entry.trim().replace(/^(['"])(.*)\1$/, '$2');
    if (dir) dirs.push(dir);
  }
  return dirs;
}

export function windowsPathExtensions(value = '.COM;.EXE;.BAT;.CMD'): string[] {
  return value.split(';').filter(Boolean);
}
