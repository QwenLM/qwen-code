export const WORKSPACE_FILE_EDIT_MAX_BYTES = 256 * 1024;

export interface WorkspaceFileSnapshot {
  text: string;
  hash: string;
  scopeRevision?: string;
}

export type WorkspaceFileSaveResult =
  | { hash: string }
  | { superseded: { hash: string; text: string } };

export interface WorkspaceFileEdit {
  read(path: string, signal: AbortSignal): Promise<WorkspaceFileSnapshot>;
  save(
    path: string,
    snapshot: WorkspaceFileSnapshot,
    text: string,
  ): Promise<WorkspaceFileSaveResult>;
  draftKey?: string;
}

export class WorkspaceFileConflict extends Error {}

export class WorkspaceFileReadError extends Error {
  constructor(readonly kind: 'invalid' | 'tooLarge') {
    super(kind);
    this.name = 'WorkspaceFileReadError';
  }
}

const MAX_CACHED_DRAFTS = 8;
const drafts = new Map<string, unknown>();

export function workspaceFileDraftKey(
  edit: Pick<WorkspaceFileEdit, 'draftKey'> | undefined,
  path: string,
): string | undefined {
  return edit?.draftKey ? `${edit.draftKey}\0${path}` : undefined;
}

export function getWorkspaceFileDraft<T>(key: string | undefined) {
  if (!key) return undefined;
  const value = drafts.get(key);
  if (value === undefined) return undefined;
  drafts.delete(key);
  drafts.set(key, value);
  return value as T;
}

export function setWorkspaceFileDraft(key: string | undefined, value: unknown) {
  if (!key) return;
  drafts.delete(key);
  drafts.set(key, value);
  while (drafts.size > MAX_CACHED_DRAFTS) {
    const oldest = drafts.keys().next().value;
    if (oldest === undefined) break;
    drafts.delete(oldest);
  }
}

export function clearWorkspaceFileDraft(key: string | undefined) {
  if (key) drafts.delete(key);
}

export function clearWorkspaceFileDraftsForEdit(draftKey: string | undefined) {
  if (!draftKey) return;
  const prefix = `${draftKey}\0`;
  for (const key of drafts.keys()) {
    if (key.startsWith(prefix)) drafts.delete(key);
  }
}

export interface WorkspaceFileBrowserSession {
  selectedPath?: string;
  regularFile?: boolean;
  editing?: string;
  readOnlyPaths?: string[];
}

const MAX_CACHED_SESSIONS = 8;
const sessions = new Map<string, WorkspaceFileBrowserSession>();

export function getWorkspaceFileBrowserSession(
  key: string | undefined,
): WorkspaceFileBrowserSession | undefined {
  if (!key) return undefined;
  const value = sessions.get(key);
  if (!value) return undefined;
  sessions.delete(key);
  sessions.set(key, value);
  return {
    ...value,
    ...(value.readOnlyPaths && {
      readOnlyPaths: [...value.readOnlyPaths],
    }),
  };
}

export function setWorkspaceFileBrowserSession(
  key: string | undefined,
  session: WorkspaceFileBrowserSession,
) {
  if (!key) return;
  sessions.delete(key);
  sessions.set(key, {
    ...session,
    ...(session.readOnlyPaths && {
      readOnlyPaths: [...session.readOnlyPaths],
    }),
  });
  while (sessions.size > MAX_CACHED_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
}

export function clearWorkspaceFileBrowserSession(key: string | undefined) {
  if (key) sessions.delete(key);
}
