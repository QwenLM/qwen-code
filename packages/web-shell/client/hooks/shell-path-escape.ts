/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type ShellKind = 'bash' | 'powershell' | 'cmd';

const SHELL_SAFE_PATH = /^[A-Za-z0-9_./-]+$/;

export function resolveShellKind(
  value: string | undefined,
): ShellKind | undefined {
  return value === 'bash' || value === 'powershell' || value === 'cmd'
    ? value
    : undefined;
}

function quoteShellPath(path: string, shell: ShellKind): string {
  switch (shell) {
    case 'powershell':
      return `'${path.replace(/'/g, "''")}'`;
    case 'cmd':
      return `"${path.replace(/"/g, '""')}"`;
    case 'bash':
    default:
      return `'${path.replace(/'/g, `'\\''`)}'`;
  }
}

function prepareShellPath(path: string): string {
  return path.startsWith('-') ? `./${path}` : path;
}

export function escapeShellPath(
  path: string,
  shell: ShellKind = 'bash',
): string {
  const target = prepareShellPath(path);
  if (SHELL_SAFE_PATH.test(target)) return target;
  return quoteShellPath(target, shell);
}

export function shellPathInsertText(
  path: string,
  shell: ShellKind = 'bash',
): string {
  return `${escapeShellPath(path, shell)} `;
}

export function shellDirectoryInsertText(
  path: string,
  shell: ShellKind = 'bash',
): string {
  const target = path.endsWith('/') ? path : `${path}/`;
  return escapeShellPath(target, shell);
}
