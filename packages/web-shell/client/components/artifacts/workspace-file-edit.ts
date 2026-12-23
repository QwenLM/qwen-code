export interface WorkspaceFileSnapshot {
  text: string;
  hash: string;
  scopeRevision?: string;
}

export interface WorkspaceFileEdit {
  read(path: string, signal: AbortSignal): Promise<WorkspaceFileSnapshot>;
  save(
    path: string,
    snapshot: WorkspaceFileSnapshot,
    text: string,
  ): Promise<{ hash: string }>;
}

export class WorkspaceFileConflict extends Error {}
