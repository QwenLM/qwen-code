/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { PromptLinkManagerContext } from '../config/standalone';
import type { EditorHandle } from '../hooks/useComposerCore';
import type { PromptLinkDraftAttribution } from '../hooks/use-prompt-link-attribution';
import {
  createDaemonPromptLinkTransport,
  type DaemonPromptLinksClient,
} from '../utils/prompt-link-transport';
import { PromptLinkDialog } from './PromptLinkDialog';
import { PromptLinksManagerDialog } from './PromptLinksManagerDialog';

export interface PromptLinkFeatureProps {
  enabled: boolean;
  sameOrigin: boolean;
  client?: { promptLinks?: () => DaemonPromptLinksClient };
  editor: RefObject<EditorHandle | null>;
  sessionId?: string;
  cwd?: string;
  workspaceId?: string;
  version: number;
  getCurrentSourceVersion: () => number;
  ready: boolean;
  onAppliedTrackedLink: (attribution: PromptLinkDraftAttribution) => void;
  onClearTrackedAttribution: () => void;
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  children: ReactNode;
}

export function PromptLinkFeature({
  enabled,
  sameOrigin,
  client,
  editor,
  sessionId,
  cwd,
  workspaceId,
  version,
  getCurrentSourceVersion,
  ready,
  onAppliedTrackedLink,
  onClearTrackedAttribution,
  onOpenSession,
  children,
}: PromptLinkFeatureProps) {
  const [managerOpen, setManagerOpen] = useState(false);
  const transport = useMemo(
    () =>
      enabled && sameOrigin
        ? createDaemonPromptLinkTransport(client)
        : undefined,
    [enabled, sameOrigin, client],
  );

  useEffect(() => {
    if (!transport && managerOpen) {
      setManagerOpen(false);
    }
  }, [transport, managerOpen]);

  const openManager = useCallback(() => {
    setManagerOpen(true);
  }, []);

  return (
    <PromptLinkManagerContext.Provider value={transport ? openManager : null}>
      {enabled && (
        <PromptLinkDialog
          editor={editor}
          sessionId={sessionId}
          cwd={cwd}
          workspaceId={workspaceId}
          version={version}
          getCurrentSourceVersion={getCurrentSourceVersion}
          ready={ready}
          transport={transport}
          onAppliedTrackedLink={onAppliedTrackedLink}
          onClearTrackedAttribution={onClearTrackedAttribution}
        />
      )}
      {transport && managerOpen && (
        <PromptLinksManagerDialog
          open={managerOpen}
          onOpenChange={setManagerOpen}
          transport={transport}
          initialDraft={editor.current?.getText()}
          workspaceId={workspaceId}
          sessionId={sessionId}
          onOpenSession={onOpenSession}
        />
      )}
      {children}
    </PromptLinkManagerContext.Provider>
  );
}
