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
 * `isPrivateWorkspaceSegment` for the same names `statusScope` hides. Windows
 * strips trailing dots/spaces per component, splits ADS suffixes at the colon
 * and resolves 8.3 aliases such as `GIT~1`, so those spellings are refused too.
 */
export function isPrivatePathSegment(segment: string): boolean {
  const own = (name: string) =>
    name === '.git' ||
    /^git~\d+$/.test(name) ||
    name === '.qwen-child-workspaces' ||
    name.startsWith('.qwen-managed-');
  const lower = segment.toLowerCase();
  return own(lower) || own(lower.split(':', 1)[0]!.replace(/[. ]+$/, ''));
}
