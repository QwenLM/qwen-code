/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { PromptLinkManagerContext } from '../config/standalone';
import type { EditorHandle } from '../hooks/useComposerCore';
import type { PromptLinkAttributionController } from '../hooks/use-prompt-link-attribution';
import { promptLinkWorkspaceId } from '../utils/prompt-link';
import { expandPromptWithReplyQuotes } from '../utils/reply-quote';
import {
  createDaemonPromptLinkTransport,
  type DaemonPromptLinksClient,
} from '../utils/prompt-link-transport';
import { PromptLinkDialog } from './PromptLinkDialog';
import { PromptLinksManagerDialog } from './PromptLinksManagerDialog';

export interface PromptLinkFeatureProps {
  enabled: boolean;
  baseUrl?: string;
  client?: { promptLinks?: () => DaemonPromptLinksClient };
  editor: RefObject<EditorHandle | null>;
  sessionId?: string;
  cwd?: string;
  workspaces: ReadonlyArray<{ id: string; cwd: string }>;
  version: number;
  ready: boolean;
  attribution: PromptLinkAttributionController;
  onOpenSession?: (sessionId: string, workspaceCwd?: string) => void;
  children: ReactNode;
}

export function PromptLinkFeature({
  enabled,
  baseUrl,
  client,
  editor,
  sessionId,
  cwd,
  workspaces,
  version,
  ready,
  attribution,
  onOpenSession,
  children,
}: PromptLinkFeatureProps) {
  const versionRef = useRef(version);
  versionRef.current = version;
  const [managerOpen, setManagerOpen] = useState(false);
  const sameOrigin = !baseUrl || baseUrl === window.location.origin;
  const workspaceId = promptLinkWorkspaceId(workspaces, cwd);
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
          getCurrentSourceVersion={() => versionRef.current}
          ready={ready && sameOrigin}
          transport={transport}
          onAppliedTrackedLink={attribution.arm}
          onClearTrackedAttribution={attribution.clear}
        />
      )}
      {transport && managerOpen && (
        <PromptLinksManagerDialog
          open={managerOpen}
          onOpenChange={setManagerOpen}
          transport={transport}
          initialDraft={
            editor.current
              ? expandPromptWithReplyQuotes(
                  editor.current.getReplyQuotes?.() ?? [],
                  editor.current.getText(),
                )
              : ''
          }
          cwd={cwd}
          workspaceId={workspaceId}
          sessionId={sessionId}
          onOpenSession={onOpenSession}
        />
      )}
      {children}
    </PromptLinkManagerContext.Provider>
  );
}
