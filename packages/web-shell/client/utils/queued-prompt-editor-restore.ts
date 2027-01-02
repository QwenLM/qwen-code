import type { DaemonInputAnnotation } from '@qwen-code/sdk/daemon';
import { parseAsyncUserReply } from '@qwen-code/qwen-code-core/utils/async-user-reply.js';
import type { EditorHandle } from '../hooks/useComposerCore';
import type { QueuedPrompt } from '../components/QueuedPromptDisplay';
import type { WebShellComposerTag } from '../customization';
import { createPromptLinkFillToken } from './prompt-link-fill';
import { planPreviewSelectionAdd } from './preview-selection-tag';
import {
  applyRestoredPromptQuotes,
  planQueuedPromptQuoteRestore,
} from './queued-prompt-quote-restore';
import { extractQueuedPromptPreviewSelections } from './queued-prompt-preview-restore';
import { takeMissingPromptAttachments } from './queued-prompt-attachment-restore';
import { parseReplyQuotesFromMessage, type ReplyQuote } from './reply-quote';

/**
 * Merge a restored prompt's text into the editor content. Restoration paths
 * (failed submits, failed mid-turn inserts, queue clears) prepend the prompt
 * above whatever the user is currently typing — but several of them can fire
 * for the same prompt across reconnects/refreshes, and a user retrying an
 * identical message produces the same text twice. Stacking those copies is
 * what #7128 reports as "inputs concatenated after refresh", so restoring
 * text that is already present at the top of the editor is a no-op.
 */
export function mergeRestoredPromptText(current: string, text: string): string {
  if (!current.trim()) return text;
  if (current === text || current.startsWith(`${text}\n`)) return current;
  return `${text}\n${current}`;
}

export interface RestoreQueuedPromptsOptions {
  editor: EditorHandle;
  prompts: readonly QueuedPrompt[];
  restoredPromptIds: Set<number>;
  onRestorePromptLink?: (restore: {
    promptLink: NonNullable<QueuedPrompt['promptLink']>;
    appliedText: string;
    fillToken: string;
    sessionId?: string;
  }) => void;
}

export function restoreQueuedPromptsIntoEditor({
  editor,
  prompts,
  restoredPromptIds,
  onRestorePromptLink,
}: RestoreQueuedPromptsOptions): boolean {
  const restorable = prompts.filter(
    (prompt) =>
      prompt.payloadCompleteness !== 'summary-only' &&
      // Removing a queued answer reopens its card. Leave the draft alone.
      !parseAsyncUserReply(prompt.text) &&
      !restoredPromptIds.has(prompt.id),
  );
  if (restorable.length === 0) return false;
  const currentText = editor.getText();
  const parsedPrompts = restorable.map((prompt) => {
    const parsed = parseReplyQuotesFromMessage(prompt.text);
    const body =
      parsed.quotes.length > 0
        ? {
            text: parsed.body,
            quotes: parsed.quotes as ReplyQuote[],
            bodyStartOffset: parsed.bodyStartOffset,
          }
        : {
            text: prompt.text,
            quotes: [] as ReplyQuote[],
            bodyStartOffset: 0,
          };
    return {
      prompt,
      body,
      preview: extractQueuedPromptPreviewSelections(
        body.text,
        prompt.inputAnnotations,
        body.bodyStartOffset,
      ),
    };
  });
  const acceptedTags = [...(editor.getTags?.() ?? [])];
  const acceptedAdditions = new Map<string, WebShellComposerTag>();
  const acceptedPreviews = parsedPrompts.map(({ preview }) => {
    if (!preview) return null;
    const additions = planPreviewSelectionAdd(acceptedTags, preview.tags);
    if (additions === null) return null;
    for (const addition of additions) {
      const existingIndex = acceptedTags.findIndex(
        (tag) => tag.id === addition.id,
      );
      if (existingIndex >= 0) acceptedTags[existingIndex] = addition;
      else acceptedTags.push(addition);
      acceptedAdditions.set(addition.id, addition);
    }
    return preview;
  });
  const prepared = parsedPrompts.map(({ prompt, body }, index) => {
    const accepted = acceptedPreviews[index] ?? null;
    return {
      prompt,
      text: accepted?.text ?? body.text,
      quotes: body.quotes,
      bodyStartOffset: accepted ? 0 : body.bodyStartOffset,
      ...(accepted ? { previewAnnotations: accepted.annotations } : {}),
    };
  });
  const planned = planQueuedPromptQuoteRestore(
    prepared,
    editor.getReplyQuotes?.(),
  );
  const restoredText = planned
    .map((entry) => entry.restoredText)
    .filter(Boolean)
    .join('\n');
  const linkPrompt = [...restorable]
    .reverse()
    .find((prompt) => prompt.promptLink && prompt.text);
  const fillToken = linkPrompt ? createPromptLinkFillToken() : undefined;
  let textAdded = false;
  if (restoredText) {
    const nextText = mergeRestoredPromptText(currentText, restoredText);
    if (nextText !== currentText) {
      if (!currentText.trim()) {
        if (fillToken) {
          editor.setText(nextText, { fillToken });
        } else {
          editor.setText(nextText);
        }
      } else {
        const addedText = nextText.slice(
          0,
          nextText.length - currentText.length,
        );
        editor.setText(addedText, {
          prepend: true,
          ...(fillToken ? { fillToken } : {}),
        });
      }
      textAdded = true;
    }
  }
  if (!textAdded) editor.restoreInputAnnotations?.([]);
  applyRestoredPromptQuotes(editor, planned);
  if (acceptedAdditions.size > 0) {
    editor.addTags([...acceptedAdditions.values()], { placement: 'top' });
  }
  const attachmentPrompts = planned.map(({ prompt }) => prompt);
  const currentAttachments =
    editor.getImages && editor.getFiles
      ? { images: editor.getImages(), files: editor.getFiles() }
      : undefined;
  const missingAttachments = takeMissingPromptAttachments(
    attachmentPrompts,
    currentAttachments,
  );
  if (missingAttachments.images.length > 0) {
    editor.restoreImages(missingAttachments.images);
  }
  if (missingAttachments.files.length > 0) {
    editor.restoreFiles(missingAttachments.files);
  }
  let annotationOffset = 0;
  const inputAnnotations: DaemonInputAnnotation[] = [];
  for (const entry of planned) {
    const { prompt, text, bodyStartOffset, overflowPrefix } = entry;
    if (!text && !overflowPrefix) continue;
    const annotations =
      'previewAnnotations' in entry
        ? entry.previewAnnotations
        : prompt.inputAnnotations;
    const prefixShift = overflowPrefix.length;
    for (const annotation of annotations ?? []) {
      const start = annotation.start - bodyStartOffset + prefixShift;
      const end = annotation.end - bodyStartOffset + prefixShift;
      if (start < 0) continue;
      inputAnnotations.push({
        ...annotation,
        start: start + annotationOffset,
        end: end + annotationOffset,
      });
    }
    annotationOffset += prefixShift + text.length;
    if (text || overflowPrefix) annotationOffset += 1;
  }
  if (inputAnnotations.length > 0) {
    editor.restoreInputAnnotations?.(inputAnnotations);
  }
  for (const prompt of restorable) {
    restoredPromptIds.add(prompt.id);
  }
  if (linkPrompt?.promptLink && fillToken) {
    onRestorePromptLink?.({
      promptLink: linkPrompt.promptLink,
      appliedText: linkPrompt.promptLink.promptLinkEdited
        ? ''
        : linkPrompt.text,
      fillToken,
      sessionId: linkPrompt.sessionId,
    });
  }
  editor.focus();
  return true;
}
