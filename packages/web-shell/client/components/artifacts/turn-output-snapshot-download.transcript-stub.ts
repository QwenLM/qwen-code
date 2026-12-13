export type SnapshotContentReader = (
  sessionId: string,
  artifactId: string,
  signal?: AbortSignal,
) => Promise<string>;

export function useTurnOutputSnapshotReader(): undefined {
  return undefined;
}

export function useArtifactSnapshotDownload(): undefined {
  return undefined;
}
