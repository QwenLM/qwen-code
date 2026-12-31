/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export type PromptSessionPreparationOwner = {
  retainOnNavigation: boolean;
  retainAttachedSession: boolean;
  deferPostCreateEffects: boolean;
  catalogWorkspaceCwd?: string;
  showInSidebar?: (title?: string, token?: symbol) => void;
};

export function createOwner(
  retainOnNavigation: boolean,
  options?: {
    retainAttachedSession?: boolean;
    deferPostCreateEffects?: boolean;
  },
): PromptSessionPreparationOwner {
  return {
    retainOnNavigation,
    retainAttachedSession: options?.retainAttachedSession ?? false,
    deferPostCreateEffects: options?.deferPostCreateEffects === true,
  };
}

export function claimJoinedPromptPreparation(
  owner: PromptSessionPreparationOwner | undefined,
  options: {
    retainOnNavigation: boolean;
    retainAttachedSession?: boolean;
    deferPostCreateEffects?: boolean;
    initialTitle?: string;
    welcomeToken?: symbol;
  },
): void {
  if (!owner) return;
  if (options.retainOnNavigation) owner.retainOnNavigation = true;
  if (options.deferPostCreateEffects) owner.deferPostCreateEffects = true;
  if (options.retainAttachedSession) {
    owner.retainAttachedSession = true;
    owner.showInSidebar?.(options.initialTitle, options.welcomeToken);
  }
}

export function registerJoinedPromptSession<
  T extends { sessionId?: string } | undefined,
>(
  allocation: T,
  initialTitle: string | undefined,
  catalogWorkspaceCwd: string | undefined,
  notify: ((sessionId: string) => void) | undefined,
  sessionCatalogController: {
    setPendingSessionTitle: (
      workspaceCwd: string,
      sessionId: string,
      displayName: string,
    ) => void;
  },
): T {
  const sessionId = allocation?.sessionId;
  if (!sessionId) return allocation;
  if (initialTitle && catalogWorkspaceCwd) {
    sessionCatalogController.setPendingSessionTitle(
      catalogWorkspaceCwd,
      sessionId,
      initialTitle,
    );
  }
  notify?.(sessionId);
  return allocation;
}
