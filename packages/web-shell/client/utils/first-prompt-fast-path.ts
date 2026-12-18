/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import {
  recordCreatedSessionInCatalog,
  type SeedCreatedSessionOptions,
} from './fresh-session-helpers.js';
import type { CreatedPromptSession } from './sessionPreparation.js';

export interface PendingManualTitleToken {
  displayName: string;
}

export interface FirstPromptPostCreateControllerOptions {
  pendingManualTitle: PendingManualTitleToken | undefined;
  pendingManualTitleRef: { current: PendingManualTitleToken | undefined };
  initialTitle: string | undefined;
  catalogWorkspaceCwd: string | undefined;
  isStandaloneContext: boolean;
  externalOnSessionCreated:
    | ((sessionId: string) => Promise<void> | void)
    | undefined;
  sessionActions: {
    renameSession: (displayName: string) => Promise<unknown>;
  };
  sessionCatalogController: {
    renamed: (
      workspaceCwd: string,
      sessionId: string,
      displayName: string,
    ) => void;
    sessionCreated: (workspaceCwd: string, sessionId: string) => void;
    clearPendingSessionTitle?: (
      workspaceCwd: string,
      sessionId: string,
    ) => void;
  };
  reloadStandaloneSessions: () => void;
}

export interface FirstPromptPostCreateController {
  createSessionOptions: {
    displayName?: string;
    titleSource?: 'manual' | 'auto';
    onSessionCreated?: (sessionId: string) => Promise<void>;
    onSessionMetadataFallback: (
      sessionId: string,
      detachedSession: DaemonSessionClient | undefined,
      createdSession: CreatedPromptSession,
    ) => void;
  };
  createFlush: (
    allocatedSessionId: string,
    created?: Pick<
      SeedCreatedSessionOptions,
      'detachedSession' | 'createdSession'
    >,
  ) => () => void;
}

export function createFirstPromptPostCreateController({
  pendingManualTitle,
  pendingManualTitleRef,
  initialTitle,
  catalogWorkspaceCwd,
  isStandaloneContext,
  externalOnSessionCreated,
  sessionActions,
  sessionCatalogController,
  reloadStandaloneSessions,
}: FirstPromptPostCreateControllerOptions): FirstPromptPostCreateController {
  let daemonAppliedManualTitle: string | undefined;

  const requestedManualTitle =
    pendingManualTitle && pendingManualTitleRef.current === pendingManualTitle
      ? pendingManualTitle.displayName
      : undefined;
  const requestedDisplayName = requestedManualTitle ?? initialTitle;
  const requestedTitleSource: 'manual' | 'auto' | undefined =
    requestedManualTitle !== undefined
      ? 'manual'
      : initialTitle !== undefined
        ? 'auto'
        : undefined;

  const onSessionMetadataFallback = (
    sessionId: string,
    detachedSession: DaemonSessionClient | undefined,
    createdSession: CreatedPromptSession,
  ) => {
    const appliedDisplayName =
      typeof createdSession.displayName === 'string' &&
      createdSession.displayName.trim().length > 0
        ? createdSession.displayName
        : undefined;
    if (
      pendingManualTitle &&
      pendingManualTitleRef.current === pendingManualTitle
    ) {
      if (appliedDisplayName !== undefined) {
        daemonAppliedManualTitle = appliedDisplayName;
      } else {
        // Older daemon or standalone create did not fold displayName: start
        // the rename without awaiting so it never blocks attachSession() or
        // the first prompt.
        const rename = (displayName: string) =>
          detachedSession
            ? detachedSession.updateMetadata({ displayName })
            : createdSession.updateMetadata
              ? createdSession.updateMetadata({ displayName })
              : sessionActions.renameSession(displayName);
        void rename(pendingManualTitle.displayName)
          .then(() => {
            if (catalogWorkspaceCwd) {
              sessionCatalogController.renamed(
                catalogWorkspaceCwd,
                sessionId,
                pendingManualTitle.displayName,
              );
            }
          })
          .catch(() => {
            if (pendingManualTitleRef.current === pendingManualTitle) {
              pendingManualTitleRef.current = undefined;
            }
            if (catalogWorkspaceCwd) {
              sessionCatalogController.clearPendingSessionTitle?.(
                catalogWorkspaceCwd,
                sessionId,
              );
            }
          });
      }
    } else if (
      initialTitle &&
      appliedDisplayName === undefined &&
      createdSession.updateMetadata
    ) {
      void createdSession
        .updateMetadata({ initialDisplayName: initialTitle })
        .catch(() => {
          if (catalogWorkspaceCwd) {
            sessionCatalogController.clearPendingSessionTitle?.(
              catalogWorkspaceCwd,
              sessionId,
            );
          }
        });
    }
  };

  const createFlush = (
    allocatedSessionId: string,
    created?: Pick<
      SeedCreatedSessionOptions,
      'detachedSession' | 'createdSession'
    >,
  ) => {
    let postCreateFlushed = false;
    return () => {
      if (postCreateFlushed || !allocatedSessionId) return;
      postCreateFlushed = true;
      if (daemonAppliedManualTitle !== undefined && catalogWorkspaceCwd) {
        sessionCatalogController.clearPendingSessionTitle?.(
          catalogWorkspaceCwd,
          allocatedSessionId,
        );
      }
      if (catalogWorkspaceCwd) {
        recordCreatedSessionInCatalog(
          sessionCatalogController,
          catalogWorkspaceCwd,
          allocatedSessionId,
          {
            pendingManualTitle:
              daemonAppliedManualTitle !== undefined
                ? { displayName: daemonAppliedManualTitle }
                : pendingManualTitle,
            initialTitle,
            detachedSession: created?.detachedSession,
            createdSession: created?.createdSession,
          },
        );
      } else if (isStandaloneContext) {
        reloadStandaloneSessions();
      }
    };
  };

  return {
    createSessionOptions: {
      ...(requestedDisplayName !== undefined
        ? {
            displayName: requestedDisplayName,
            titleSource: requestedTitleSource,
          }
        : {}),
      ...(externalOnSessionCreated
        ? {
            onSessionCreated: async (sessionId) => {
              await externalOnSessionCreated(sessionId);
            },
          }
        : {}),
      onSessionMetadataFallback,
    },
    createFlush,
  };
}
