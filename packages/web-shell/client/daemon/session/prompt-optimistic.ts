/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInputAnnotation,
  DaemonSessionAttachmentReference,
  DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
import type { DaemonPromptFile } from './types.js';

export interface NormalizedPromptImage {
  data: string;
  mimeType: string;
}

export interface NormalizedPromptFile {
  name: string;
  data: Blob;
  text?: string;
  mimeType: string;
}

export function normalizePromptFiles(
  files: readonly DaemonPromptFile[] | undefined,
): NormalizedPromptFile[] {
  return (files ?? []).map((file) => ({
    name: file.name,
    data: file.data ?? new Blob([file.text ?? '']),
    ...(file.text !== undefined ? { text: file.text } : {}),
    mimeType:
      file.mimeType || file.mediaType || file.media_type || 'text/plain',
  }));
}

export function promptFilesForTranscript(
  files: readonly NormalizedPromptFile[],
  fileReferences: ReadonlyArray<DaemonSessionAttachmentReference | undefined>,
  includeData = false,
) {
  return files.map((file, index) => ({
    name: fileReferences[index]?.attachmentId ?? file.name,
    mimeType: file.mimeType,
    ...(file.text !== undefined ? { text: file.text } : {}),
    ...(includeData ? { data: file.data } : {}),
    ...(fileReferences[index]
      ? { attachmentId: fileReferences[index].attachmentId }
      : {}),
  }));
}

export function appendLocalPromptMessage(
  store: DaemonTranscriptStore,
  text: string,
  images: NormalizedPromptImage[],
  files: readonly NormalizedPromptFile[],
  fileReferences: ReadonlyArray<DaemonSessionAttachmentReference | undefined>,
  includeData: boolean,
  inputAnnotations?: DaemonInputAnnotation[],
): string | undefined {
  const previousTailBlock = store.getSnapshot().blocks.at(-1);
  store.appendLocalUserMessage(
    text,
    images,
    inputAnnotations ? { inputAnnotations } : undefined,
    promptFilesForTranscript(files, fileReferences, includeData),
  );
  const appendedBlock = store.getSnapshot().blocks.at(-1);
  return appendedBlock && appendedBlock !== previousTailBlock
    ? appendedBlock.id
    : undefined;
}

// Accepted uploads always carry a reference per file, so patching with
// `includeData = false` is what releases the optimistic block's local Blob.
// Without any reference the prompt never left this client: keep the Blob so the
// draft can be retried.
export function syncOptimisticPromptFiles(
  store: DaemonTranscriptStore,
  blockId: string | undefined,
  files: readonly NormalizedPromptFile[],
  fileReferences: ReadonlyArray<DaemonSessionAttachmentReference | undefined>,
): void {
  if (!blockId || files.length === 0 || !fileReferences.some(Boolean)) return;
  store.updateLocalUserMessage?.(blockId, {
    files: promptFilesForTranscript(files, fileReferences),
  });
}
