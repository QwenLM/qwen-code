/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellSessionArtifact } from '../components/artifacts/session-artifact-contract';
import type {
  WebShellArtifactActionSlotProps,
  WebShellArtifactActionSurface,
  WebShellFileActionSlotProps,
  WebShellFileActionSurface,
} from './slot-types';
import {
  SlotEntryBoundary,
  useHasSlotEntries,
  useListSlotEntries,
} from './WebShellSlotProvider';

export function useHasArtifactActionSlots(): boolean {
  return useHasSlotEntries('artifact.actions');
}

export function FileActionsSlot({
  path,
  workspaceCwd,
  sizeBytes,
  mimeType,
  surface,
}: WebShellFileActionSlotProps) {
  const entries = useListSlotEntries('file.actions');
  if (entries.length === 0) return null;
  const slotProps: WebShellFileActionSlotProps = {
    path,
    workspaceCwd,
    sizeBytes,
    mimeType,
    surface,
  };
  return (
    <>
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="file.actions"
          entryId={entry.id}
          render={entry.render}
          slotProps={slotProps}
          resetKeys={[entry, path, surface]}
        />
      ))}
    </>
  );
}

export function ArtifactActionsSlot({
  artifact,
  workspaceCwd,
  currentSessionId,
  surface,
}: WebShellArtifactActionSlotProps) {
  const entries = useListSlotEntries('artifact.actions');
  if (entries.length === 0) return null;
  const slotProps: WebShellArtifactActionSlotProps = {
    artifact,
    workspaceCwd,
    currentSessionId,
    surface,
  };
  return (
    <>
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="artifact.actions"
          entryId={entry.id}
          render={entry.render}
          slotProps={slotProps}
          resetKeys={[entry, artifact.id, surface]}
        />
      ))}
    </>
  );
}

/**
 * Renders shared `file.actions` and/or `artifact.actions` slots for the active
 * right-panel preview tab. Returns `null` with zero wrapper DOM when no plugin
 * contributes to the applicable slots.
 */
export function ActiveTabPluginActionBar({
  filePath,
  fileMimeType,
  artifact,
  workspaceCwd,
  currentSessionId,
  fileSurface = 'file-preview',
  artifactSurface = 'artifact-detail',
}: {
  filePath?: string;
  fileMimeType?: string;
  artifact?: WebShellSessionArtifact;
  workspaceCwd?: string;
  currentSessionId?: string;
  fileSurface?: WebShellFileActionSurface;
  artifactSurface?: WebShellArtifactActionSurface;
}) {
  const hasFileActions = useHasSlotEntries('file.actions');
  const hasArtifactActions = useHasSlotEntries('artifact.actions');
  const showFile = Boolean(filePath && hasFileActions);
  const showArtifact = Boolean(artifact && hasArtifactActions);
  if (!showFile && !showArtifact) return null;

  return (
    <div
      className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 border-b border-border px-3 py-1.5 empty:hidden"
      data-testid="active-tab-plugin-actions"
    >
      {showFile && filePath && (
        <FileActionsSlot
          path={filePath}
          workspaceCwd={workspaceCwd}
          sizeBytes={artifact?.sizeBytes}
          mimeType={fileMimeType ?? artifact?.mimeType}
          surface={fileSurface}
        />
      )}
      {showArtifact && artifact && (
        <ArtifactActionsSlot
          artifact={artifact}
          workspaceCwd={workspaceCwd}
          currentSessionId={currentSessionId}
          surface={artifactSurface}
        />
      )}
    </div>
  );
}
