/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { useCallback, type MutableRefObject, type RefObject } from 'react';
import type { WebShellArtifactCustomization } from '../../customization';
import {
  createComposerTagForItem,
  fileReferenceInsertText,
  FILE_PROVIDER_ID,
  sanitizeAtMentionItem,
} from '../../hooks/useAtMentionSources';
import type { EditorHandle } from '../../hooks/useComposerCore';
import type { DaemonFileScope } from './daemon-workspace-files';
import type { WebShellSessionArtifact } from './session-artifact-contract';

export type ArtifactComposerReveal = (focus?: () => void) => boolean;

export interface ArtifactEditOptions {
  byTurn: ReadonlyMap<string, readonly WebShellSessionArtifact[]>;
  onEdit: (path: string) => void;
}

export function resolveArtifactPanelEditTarget(
  artifactEdit: ArtifactEditOptions | undefined,
  composerEnabled: boolean | undefined,
  activeTab: { kind?: string; artifactId?: string } | undefined,
  activeArtifact: WebShellSessionArtifact | undefined,
  sessionArtifacts: readonly WebShellSessionArtifact[] | undefined,
): WebShellSessionArtifact | undefined {
  if (
    !artifactEdit ||
    !composerEnabled ||
    activeTab?.kind !== 'artifact' ||
    !activeArtifact ||
    !sessionArtifacts?.includes(activeArtifact)
  ) {
    return undefined;
  }
  if (activeArtifact.storage !== 'published') return activeArtifact;
  for (const group of artifactEdit.byTurn.values()) {
    const snapshot = group.find(
      (item) => item.id === activeTab.artifactId && item.linkedSource,
    );
    if (snapshot) return snapshot;
  }
  return activeArtifact;
}

export function useArtifactComposerReveal({
  artifactPanelOpenRef,
  closeArtifactPanel,
  editorRef,
  expandMobileComposerIfCollapsed,
  panelComposerFocusRef,
  setArtifactPanelFullscreen,
  useFloatingArtifactPanel,
}: {
  artifactPanelOpenRef: MutableRefObject<boolean>;
  closeArtifactPanel: () => void;
  editorRef: RefObject<EditorHandle | null>;
  expandMobileComposerIfCollapsed: () => void;
  panelComposerFocusRef: MutableRefObject<(() => void) | null>;
  setArtifactPanelFullscreen: (fullscreen: boolean) => void;
  useFloatingArtifactPanel: boolean;
}) {
  return useCallback(
    (focus = () => editorRef.current?.focus()) => {
      const deferred = useFloatingArtifactPanel && artifactPanelOpenRef.current;
      if (deferred) {
        panelComposerFocusRef.current = focus;
        closeArtifactPanel();
      } else {
        setArtifactPanelFullscreen(false);
      }
      expandMobileComposerIfCollapsed();
      return deferred;
    },
    [
      artifactPanelOpenRef,
      closeArtifactPanel,
      editorRef,
      expandMobileComposerIfCollapsed,
      panelComposerFocusRef,
      setArtifactPanelFullscreen,
      useFloatingArtifactPanel,
    ],
  );
}

export function useArtifactFileReference({
  editorRef,
  revealPanelComposer,
  sessionAttachmentsOwner,
}: {
  editorRef: RefObject<EditorHandle | null>;
  revealPanelComposer: ArtifactComposerReveal;
  sessionAttachmentsOwner: { isCurrent: () => boolean };
}) {
  const referenceFile = useCallback(
    (path: string, placement: 'inline' | 'top') => {
      const editor = editorRef.current;
      const tag = createComposerTagForItem(
        FILE_PROVIDER_ID,
        sanitizeAtMentionItem({
          id: `file:${path}`,
          targetPath: path,
          label: path.split('/').at(-1) ?? path,
          description: path,
          kind: 'insert',
          fileKind: 'file',
        }),
        fileReferenceInsertText(path),
      );
      if (!tag || !editor) return;
      const focusDeferred = revealPanelComposer();
      if (
        placement === 'inline' ||
        !editor.getInlineTags?.().some((item) => item.id === tag.id)
      ) {
        editor.addTags([tag], { placement, position: 'end' });
      }
      if (!focusDeferred) {
        requestAnimationFrame(() => {
          if (editorRef.current === editor) editor.focus();
        });
      }
    },
    [editorRef, revealPanelComposer],
  );
  const editArtifact = useCallback(
    (path: string) => {
      if (sessionAttachmentsOwner.isCurrent()) referenceFile(path, 'top');
    },
    [referenceFile, sessionAttachmentsOwner],
  );
  return { editArtifact, referenceFile };
}

export function resolveArtifactEditHandler({
  artifactsError,
  artifactsHydrated,
  artifactsLoading,
  artifactsProvider,
  artifact,
  composerWorkspaceCwd,
  dialogOpen,
  editArtifact,
  fileScope,
  filterArtifact,
  hostOwnsArtifactPreview,
  sessionId,
  tableComposerEnabled,
  artifactWorkspaceTarget,
}: {
  artifactsError: unknown;
  artifactsHydrated: boolean;
  artifactsLoading: boolean;
  artifactsProvider?: unknown;
  artifact?: WebShellArtifactCustomization;
  composerWorkspaceCwd?: string;
  dialogOpen: boolean;
  editArtifact: (path: string) => void;
  fileScope?: DaemonFileScope;
  filterArtifact?: unknown;
  hostOwnsArtifactPreview: boolean;
  sessionId?: string;
  tableComposerEnabled?: boolean;
  artifactWorkspaceTarget?: { workspaceCwd: string; workspaceId?: string };
}) {
  return tableComposerEnabled &&
    !dialogOpen &&
    !artifactsProvider &&
    !artifact?.onClick &&
    !filterArtifact &&
    !hostOwnsArtifactPreview &&
    artifactsHydrated &&
    !artifactsLoading &&
    !artifactsError &&
    sessionId &&
    fileScope &&
    artifactWorkspaceTarget &&
    fileScope.cwd === artifactWorkspaceTarget.workspaceCwd &&
    fileScope.workspaceId === artifactWorkspaceTarget.workspaceId &&
    composerWorkspaceCwd === fileScope.cwd
    ? editArtifact
    : undefined;
}
