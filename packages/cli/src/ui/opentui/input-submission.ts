/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import {
  CLIPBOARD_PASTE_FRAMING,
  framePasteExpansion,
  restorePasteDraft,
} from '../utils/paste-placeholders.js';

export interface OpenTuiRestoredDraft {
  readonly modelText: string;
  readonly displayText: string;
  readonly submittedPrompt?: string;
  readonly humanInput?: HumanPromptInput;
  readonly hasUnknownInput: boolean;
  readonly pasteExpansions?: ReadonlyMap<string, string>;
}

export interface OpenTuiInputSubmission {
  text: string;
  imagePaths?: readonly string[];
  submittedPrompt?: string;
  deferUntilIdle?: boolean;
  displayText?: string;
  humanInput?: HumanPromptInput;
  hasUnknownInput?: boolean;
  pasteExpansions?: ReadonlyMap<string, string>;
  restoredDraft?: OpenTuiRestoredDraft;
}

/** Restore queue entries and a successor draft without losing their source. */
export function restoreInputSubmissions(
  entries: readonly OpenTuiInputSubmission[],
  separator = '\n\n',
  pendingPastes: ReadonlyMap<string, string> = new Map(),
): OpenTuiInputSubmission {
  let pasteExpansions = new Map(pendingPastes);
  const drafts = entries.map((entry) =>
    entry.restoredDraft &&
    (entry.displayText ?? entry.text) === entry.restoredDraft.displayText
      ? entry.restoredDraft
      : {
          modelText: entry.text,
          displayText: entry.displayText ?? entry.text,
          submittedPrompt: entry.submittedPrompt,
          humanInput: entry.humanInput,
          hasUnknownInput: entry.hasUnknownInput ?? !entry.humanInput,
          pasteExpansions: entry.pasteExpansions,
        },
  );
  const displayText = drafts
    .map((draft) => {
      const restored = restorePasteDraft(
        draft.displayText,
        draft.pasteExpansions ?? new Map(),
        pasteExpansions,
      );
      pasteExpansions = restored.pasteExpansions;
      return restored.text;
    })
    .join(separator);
  const humanTexts = drafts.flatMap((draft) =>
    draft.humanInput ? [draft.humanInput.text] : [],
  );
  const submittedPrompt = drafts.every(
    (draft) => draft.submittedPrompt !== undefined,
  )
    ? drafts.map((draft) => draft.submittedPrompt!).join(separator)
    : undefined;
  let hasFramedPaste = false;
  const framingSuffix = `\n${CLIPBOARD_PASTE_FRAMING}`;
  const modelText = drafts
    .map((draft) => {
      const text = draft.modelText;
      if (
        draft.pasteExpansions?.size &&
        text.endsWith(framingSuffix) &&
        framePasteExpansion(draft.displayText, draft.pasteExpansions) === text
      ) {
        hasFramedPaste = true;
        return text.slice(0, -framingSuffix.length);
      }
      return text;
    })
    .join(separator);
  return {
    text: displayText,
    imagePaths: entries.flatMap((entry) => entry.imagePaths ?? []),
    ...(submittedPrompt !== undefined ? { submittedPrompt } : {}),
    deferUntilIdle: entries.every((entry) => entry.deferUntilIdle),
    restoredDraft: {
      displayText,
      modelText: hasFramedPaste ? modelText + framingSuffix : modelText,
      ...(submittedPrompt !== undefined ? { submittedPrompt } : {}),
      hasUnknownInput: drafts.some((draft) => draft.hasUnknownInput),
      ...(humanTexts.length
        ? { humanInput: { text: humanTexts.join(separator) } }
        : {}),
      ...(pasteExpansions.size ? { pasteExpansions } : {}),
    },
  };
}

export type OpenTuiCancelSettled = (
  input:
    | {
        kind: 'cancelled';
        queued: OpenTuiInputSubmission | null;
        prompt: OpenTuiInputSubmission | null;
      }
    | { kind: 'reset' },
) => boolean | void;

export interface OpenTuiComposerHandle {
  getText(): string;
  /** The editor can be empty while its draft is still being submitted. */
  hasPendingSubmission?(): boolean;
  setText(text: string): void;
  cancelTurn?(): void;
  submitDraft?(text: string): Promise<void>;
  /** Puts a prompt back ahead of whatever the composer holds. */
  restoreSubmission?(submission: OpenTuiInputSubmission): void;
  invalidateImportedInput?(): void;
}

/**
 * The entry's hold on the composer. When a dialog replaces the composer, a
 * returned prompt waits here until the next mount. Live previews keep it mounted.
 */
export interface OpenTuiComposerSlot {
  current: OpenTuiComposerHandle | null;
  returned?: OpenTuiInputSubmission;
}

/** Puts a prompt back in the composer, or keeps it until one mounts. */
export function returnToComposer(
  slot: OpenTuiComposerSlot,
  submission: OpenTuiInputSubmission,
  options?: { unmounting?: boolean },
): void {
  // A composer about to unmount would lose what it was handed, so the text
  // waits for the next mount instead.
  const restore = options?.unmounting
    ? undefined
    : slot.current?.restoreSubmission;
  if (restore) {
    restore(submission);
    return;
  }
  // Each prompt goes back ahead of what came back before it, as it does in a
  // mounted composer.
  slot.returned = slot.returned
    ? restoreInputSubmissions([submission, slot.returned], '\n')
    : submission;
}
