/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isSessionLevelNotFound,
  type DaemonSessionAttachmentReference,
  type DaemonSessionClient,
  type PromptContentBlock,
} from '@qwen-code/sdk/daemon';
import { extractHttpStatus } from './httpErrors.js';
import {
  attachmentUriForName,
  daemonPromptImageToBlob,
  toDaemonPromptContent,
  withAttachmentTokens,
} from './promptContent.js';

export function imageAttachmentMimeType(mimeType: string): string {
  return mimeType.split(';', 1)[0]?.trim().toLowerCase() || mimeType;
}

export function imageAttachmentName(mimeType: string): string {
  const extension = imageAttachmentMimeType(mimeType)
    .slice('image/'.length)
    .split('+', 1)[0];
  return `image.${extension === 'jpg' ? 'jpeg' : extension || 'img'}`;
}

export class AttachmentUploadError extends Error {
  constructor(readonly reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

export async function promptContentWithUploadedAttachments(
  session: DaemonSessionClient,
  text: string,
  images: ReadonlyArray<{ data: string; mimeType: string }>,
  files: ReadonlyArray<{
    name: string;
    data: Blob;
    text?: string;
    mimeType: string;
  }>,
  discardAttachments: boolean,
  supportsAttachmentUpload: boolean,
  signal?: AbortSignal,
): Promise<{
  content: PromptContentBlock[];
  references: DaemonSessionAttachmentReference[];
  fileReferences: DaemonSessionAttachmentReference[];
}> {
  if (discardAttachments) {
    return {
      content: toDaemonPromptContent(text),
      references: [],
      fileReferences: [],
    };
  }
  const canUploadAttachments =
    supportsAttachmentUpload && typeof session.uploadAttachment === 'function';
  if (files.length > 0 && !canUploadAttachments) {
    throw new Error('File attachment upload is not supported');
  }
  const uploadableImages = canUploadAttachments
    ? images.filter((image) => image.mimeType !== 'image/*')
    : [];
  const inlineImages = images.filter(
    (image) => !uploadableImages.includes(image),
  );
  const uploadableFiles = canUploadAttachments ? files : [];
  const inlineFiles = files.filter((file) => !uploadableFiles.includes(file));
  if (uploadableImages.length === 0 && uploadableFiles.length === 0) {
    return {
      content: toDaemonPromptContent(text, images, files),
      references: [],
      fileReferences: [],
    };
  }
  const results = await Promise.allSettled([
    ...uploadableImages.map(
      async (image) =>
        await session.uploadAttachment(
          daemonPromptImageToBlob(image),
          imageAttachmentName(image.mimeType),
          imageAttachmentMimeType(image.mimeType),
          signal,
        ),
    ),
    ...uploadableFiles.map(
      async (file) =>
        await session.uploadAttachment(
          file.data,
          file.name,
          file.mimeType,
          signal,
        ),
    ),
  ]);
  const references = results.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
  const failures = results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  const failure = failures[0];
  if (!failure) {
    const content = toDaemonPromptContent(text, inlineImages, inlineFiles);
    const fileReferences = references.slice(uploadableImages.length);
    content[0] = {
      type: 'text',
      text: withAttachmentTokens(
        text,
        files.map((file, index) =>
          attachmentUriForName(
            fileReferences[index]?.attachmentId ?? file.name,
          ),
        ),
      ),
    };
    content.splice(1, 0, ...references);
    return {
      content,
      references,
      fileReferences,
    };
  }
  await removeUploadedAttachments(session, references);
  const uploadError = failures.find(
    ({ reason }) =>
      isSessionLevelNotFound(reason) || extractHttpStatus(reason) !== 404,
  );
  if (uploadError || uploadableFiles.length > 0) {
    throw new AttachmentUploadError((uploadError ?? failure).reason);
  }
  return {
    content: toDaemonPromptContent(text, images, files),
    references: [],
    fileReferences: [],
  };
}

export async function removeUploadedAttachments(
  session: DaemonSessionClient,
  references: readonly DaemonSessionAttachmentReference[],
): Promise<void> {
  await Promise.allSettled(
    references.map((reference) =>
      session.removeAttachment(reference.attachmentId),
    ),
  );
}
