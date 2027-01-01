/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  PromptLinkAttributionController,
  PromptLinkSubmissionMeta,
} from '../hooks/use-prompt-link-attribution';

export interface RestoredPromptLinkAttribution {
  readonly promptLink: PromptLinkSubmissionMeta;
  readonly appliedText: string;
  readonly fillToken: string;
  readonly sessionId?: string;
}

export function createRestoredPromptLinkHandler(
  controller: PromptLinkAttributionController,
  sourceVersionRef: { readonly current: number },
  getCwd: () => string | undefined,
): (restore: RestoredPromptLinkAttribution) => void {
  return (restore) => {
    const cwd = getCwd();
    if (!cwd) return;
    controller.arm({
      linkId: restore.promptLink.promptLinkId,
      appliedText: restore.appliedText,
      fillToken: restore.fillToken,
      sourceVersion: sourceVersionRef.current,
      ...(restore.sessionId !== undefined
        ? { sessionId: restore.sessionId }
        : {}),
      cwd,
    });
  };
}
