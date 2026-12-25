/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import type { PromptFile, PromptImage } from '../adapters/promptTypes.js';
import type { WebShellComposerTag } from '../customization.js';
import { markPastedImagesSubmitted } from '../hooks/pasted-image-uploads.js';
import { startsWithShellBang } from '../components/composer/shell-mode-input.js';

export interface EarlyPromptDraftEditor {
  hasInput(): boolean;
  setText(text: string): void;
  addTags?(tags: readonly WebShellComposerTag[]): void;
  restoreImages?(images: readonly PromptImage[]): void;
  restoreFiles?(files: readonly PromptFile[]): void;
  restoreInputAnnotations?(
    inputAnnotations: readonly DaemonInputAnnotation[],
  ): void;
}

export interface EarlyPromptCommit {
  readonly committed: boolean;
  readonly restore: () => void;
  readonly restoreIfCommitted: () => void;
}

export function createEarlyPromptCommit(params: {
  startedWithoutSession: boolean;
  deferred: boolean;
  commit?: () => void;
  optimisticUserMessage?: boolean;
  retry?: boolean;
  overloadPaused?: boolean;
  managedMode?: boolean;
  shellCommandEnabled?: boolean;
  shellMode?: boolean;
  text: string;
  draftText?: string;
  draftTags?: readonly WebShellComposerTag[];
  images?: readonly PromptImage[];
  files?: readonly PromptFile[];
  getText: () => string;
  getInputAnnotations: () => DaemonInputAnnotation[] | undefined;
  getEditor: () => EarlyPromptDraftEditor | null | undefined;
  owner: { sessionId: string | undefined; sourceVersion: number };
  getCurrentSessionId: () => string | undefined;
  getCurrentSourceVersion: () => number;
  getAllocatedSessionId: () => string | undefined;
  onRestored?: () => void;
}): EarlyPromptCommit {
  const trimmed = params.text.trimStart();
  const isShellCommand =
    params.shellCommandEnabled !== false &&
    startsWithShellBang(trimmed) &&
    (params.shellMode === true || !/[\r\n]/.test(trimmed));
  const committed =
    params.startedWithoutSession &&
    !params.deferred &&
    Boolean(params.commit) &&
    params.optimisticUserMessage !== false &&
    !params.retry &&
    !params.overloadPaused &&
    !params.managedMode &&
    !trimmed.startsWith('/') &&
    !isShellCommand;
  if (committed) {
    markPastedImagesSubmitted(params.images);
    params.commit?.();
  }
  const ownerIsCurrent = () => {
    if (params.getCurrentSourceVersion() !== params.owner.sourceVersion) {
      return false;
    }
    const currentSessionId = params.getCurrentSessionId();
    return (
      currentSessionId === params.owner.sessionId ||
      (params.owner.sessionId === undefined &&
        (currentSessionId === undefined ||
          currentSessionId === params.getAllocatedSessionId()))
    );
  };
  const restore = () => {
    if (!ownerIsCurrent()) return;
    const editor = params.getEditor();
    if (!editor || editor.hasInput()) return;
    const annotations = params.getInputAnnotations();
    editor.setText(params.draftText ?? params.getText());
    if (params.draftTags?.length) editor.addTags?.(params.draftTags);
    if (params.images?.length) editor.restoreImages?.(params.images);
    if (params.files?.length) editor.restoreFiles?.(params.files);
    if (annotations?.length) editor.restoreInputAnnotations?.(annotations);
    params.onRestored?.();
  };
  return {
    committed,
    restore,
    restoreIfCommitted: () => {
      if (committed) restore();
    },
  };
}
