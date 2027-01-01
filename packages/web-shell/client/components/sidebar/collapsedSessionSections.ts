import { SCHEDULED_TASK_SECTION_ID_PREFIX } from './scheduled-task-session-groups';
import { writeUiPreference } from '../../config/desktop-ui-preferences';

/**
 * Shared localStorage helpers for Web Shell session-organization collapse
 * state. Primary sidebar and per-workspace sections both write into one app
 * key so preferences survive reload without competing overwrites.
 *
 * Id conventions:
 * - Primary catalog: `group:<id>`, `recent`, `color:<name>`,
 *   `scheduled-task:<taskId>`, `channel-type:<type>`
 * - Workspace-scoped: `ws:<workspaceId>|group:<id>` (including automatic
 *   scheduled-task ids), `ws:<workspaceId>|ungrouped`
 * - Scheduled-task sections start collapsed, so the ones the user opened are
 *   recorded, as `expanded:scheduled-task:<taskId>` in the place of the id.
 */

export const COLLAPSED_SESSION_SECTIONS_STORAGE_KEY =
  'qwen-code-web-shell-collapsed-session-groups';

const WORKSPACE_SECTION_PREFIX = 'ws:';

const EXPANDED_SECTION_PREFIX = 'expanded:';

export function isSessionSectionExpanded(
  storedIds: ReadonlySet<string>,
  id: string,
): boolean {
  return id.startsWith(SCHEDULED_TASK_SECTION_ID_PREFIX)
    ? storedIds.has(`${EXPANDED_SECTION_PREFIX}${id}`)
    : !storedIds.has(id);
}

export function toggleSessionSectionId(
  storedIds: ReadonlySet<string>,
  id: string,
): Set<string> {
  const storedId = id.startsWith(SCHEDULED_TASK_SECTION_ID_PREFIX)
    ? `${EXPANDED_SECTION_PREFIX}${id}`
    : id;
  const next = new Set(storedIds);
  if (!next.delete(storedId)) next.add(storedId);
  return next;
}

export function isPrimaryCollapsedSectionId(id: string): boolean {
  return !id.startsWith(WORKSPACE_SECTION_PREFIX);
}

export function workspaceGroupSectionId(
  workspaceId: string,
  groupId: string,
): string {
  return `${WORKSPACE_SECTION_PREFIX}${workspaceId}|group:${groupId}`;
}

export function workspaceUngroupedSectionId(workspaceId: string): string {
  return `${WORKSPACE_SECTION_PREFIX}${workspaceId}|ungrouped`;
}

export function isWorkspaceCollapsedSectionId(
  workspaceId: string,
  id: string,
): boolean {
  return id.startsWith(`${WORKSPACE_SECTION_PREFIX}${workspaceId}|`);
}

export function readCollapsedSessionSectionIds(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
    );
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      ),
    );
  } catch {
    return new Set();
  }
}

export function writeCollapsedSessionSectionIds(
  ids: ReadonlySet<string>,
): void {
  try {
    writeUiPreference(
      COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      JSON.stringify(Array.from(ids).sort()),
    );
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
  }
}

/**
 * Replace one owner's subset of collapsed ids while preserving other owners
 * (primary vs per-workspace), so parallel writers do not clobber each other.
 */
export function replaceOwnedCollapsedSessionSectionIds(
  ownedIds: ReadonlySet<string>,
  isOwned: (id: string) => boolean,
): void {
  const stored = readCollapsedSessionSectionIds();
  const next = new Set(Array.from(stored).filter((id) => !isOwned(id)));
  for (const id of ownedIds) next.add(id);
  writeCollapsedSessionSectionIds(next);
}

export function readWorkspaceCollapsedGroupIds(
  workspaceId: string,
): Set<string> {
  const stored = readCollapsedSessionSectionIds();
  const local = new Set<string>();
  const groupPrefix = `${WORKSPACE_SECTION_PREFIX}${workspaceId}|group:`;
  const ungroupedId = workspaceUngroupedSectionId(workspaceId);
  for (const id of stored) {
    if (id === ungroupedId) {
      local.add('ungrouped');
    } else if (id.startsWith(groupPrefix)) {
      local.add(id.slice(groupPrefix.length));
    }
  }
  return local;
}

export function writeWorkspaceCollapsedGroupIds(
  workspaceId: string,
  localIds: ReadonlySet<string>,
): void {
  const owned = new Set<string>();
  for (const id of localIds) {
    owned.add(
      id === 'ungrouped'
        ? workspaceUngroupedSectionId(workspaceId)
        : workspaceGroupSectionId(workspaceId, id),
    );
  }
  replaceOwnedCollapsedSessionSectionIds(owned, (id) =>
    isWorkspaceCollapsedSectionId(workspaceId, id),
  );
}

/**
 * Working folds start collapsed by default (the whole purpose of the feature
 * is to keep autonomously running sessions out of the way), so storage records
 * the set of scope ids the user explicitly expanded.
 */
export const EXPANDED_WORKING_SECTIONS_STORAGE_KEY =
  'qwen.web-shell.sidebar.expanded-working-sections';

export function readExpandedWorkingSectionIds(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(
      EXPANDED_WORKING_SECTIONS_STORAGE_KEY,
    );
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      ),
    );
  } catch {
    return new Set();
  }
}

export function writeExpandedWorkingSectionIds(ids: ReadonlySet<string>): void {
  try {
    writeUiPreference(
      EXPANDED_WORKING_SECTIONS_STORAGE_KEY,
      JSON.stringify(Array.from(ids).sort()),
    );
  } catch {
    // localStorage can be unavailable in private or embedded contexts.
  }
}

export function readWorkingSectionExpanded(scopeId: string): boolean {
  return readExpandedWorkingSectionIds().has(scopeId);
}

export function writeWorkingSectionExpanded(
  scopeId: string,
  expanded: boolean,
): void {
  const stored = readExpandedWorkingSectionIds();
  if (expanded) stored.add(scopeId);
  else stored.delete(scopeId);
  writeExpandedWorkingSectionIds(stored);
}
