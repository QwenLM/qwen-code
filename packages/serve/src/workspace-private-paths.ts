/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pathspecs that hide private workspace directories from status-like queries.
 *
 * Sibling checkouts (`.qwen-managed-worktrees`), child workspaces
 * (`.qwen-child-workspaces`), managed state files and any `.qwen-managed-*`
 * entry are managed by the runtime, never workspace content. Each name gets a
 * directory pathspec plus a recursive pathspec so the entry itself and
 * everything below it are excluded at any nesting depth.
 */
export const statusScope = [
  '--',
  ...['.git', '.qwen-child-workspaces', '.qwen-managed-*'].flatMap((name) => [
    `:(top,exclude,icase,glob)**/${name}`,
    `:(top,exclude,icase,glob)**/${name}/**`,
  ]),
];

/**
 * Matches one path segment owned by the runtime, mirroring
 * `isPrivateWorkspaceSegment` for the same names `statusScope` hides. Case is
 * folded everywhere because a case-insensitive volume aliases `.GIT` to `.git`;
 * trailing dots/spaces, `:` streams and 8.3 names such as `GIT~1` are Windows
 * spellings only and are refused there.
 */
export function isPrivatePathSegment(
  segment: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const own = (name: string) =>
    name === '.git' ||
    name === '.qwen-child-workspaces' ||
    name.startsWith('.qwen-managed-');
  const lower = segment.toLowerCase();
  if (own(lower)) return true;
  if (platform !== 'win32') return false;
  const base = lower.split(':', 1)[0]!.replace(/[. ]+$/, '');
  return own(base) || /^git~\d+$/.test(base);
}
