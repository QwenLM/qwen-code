/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const SHELL_SAFE_PATH = /^[A-Za-z0-9_./:@%+,-]+$/;

export function escapeShellPath(path: string): string {
  if (SHELL_SAFE_PATH.test(path)) return path;
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

export function shellPathInsertText(path: string): string {
  return `${escapeShellPath(path)} `;
}
