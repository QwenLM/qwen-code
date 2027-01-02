/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptContentBlock } from '@qwen-code/sdk/daemon';
import type { PromptFile, PromptImage } from '../adapters/promptTypes';

export function toStoreImages(
  images: readonly PromptImage[] | undefined,
): Array<{ data: string; mimeType: string }> | undefined {
  if (!images || images.length === 0) return undefined;
  return images.map((image) => ({
    data: image.data,
    mimeType: image.media_type || 'image/*',
  }));
}

/**
 * Recover queued-row images from a reconciliation snapshot's media blocks.
 * After a page refresh the in-memory pending admission is gone, so the daemon
 * snapshot is the only source left for the attachments.
 */
export function contentToImages(
  content: readonly PromptContentBlock[] | undefined,
): PromptImage[] | undefined {
  if (!content || content.length === 0) return undefined;
  const images: PromptImage[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const record = block as Record<string, unknown>;
    if (record['type'] !== 'image') continue;
    const data = record['data'];
    const mimeType = record['mimeType'];
    if (typeof data === 'string') {
      images.push({
        data,
        media_type: typeof mimeType === 'string' ? mimeType : 'image/*',
      });
    }
  }
  return images.length > 0 ? images : undefined;
}

export function contentToFiles(
  content: readonly PromptContentBlock[] | undefined,
): PromptFile[] | undefined {
  if (!content || content.length === 0) return undefined;
  const files: PromptFile[] = [];
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue;
    const record = block as Record<string, unknown>;
    if (
      record['type'] !== 'resource' ||
      typeof record['attachmentId'] !== 'string'
    ) {
      continue;
    }
    files.push({
      name: record['attachmentId'],
      attachmentId: record['attachmentId'],
      media_type:
        typeof record['mimeType'] === 'string'
          ? record['mimeType']
          : 'application/octet-stream',
      ...(typeof record['size'] === 'number' ? { size: record['size'] } : {}),
    });
  }
  return files.length > 0 ? files : undefined;
}

// The SDK substitutes this text block for a attachment reference it could not
// hydrate (DaemonSessionClient.hydrateBlock); keep in sync with the SDK.
const MEDIA_UNAVAILABLE_PLACEHOLDER = '[Attachment is no longer available]';

export function contentHasDegradedMedia(
  content: readonly PromptContentBlock[] | undefined,
): boolean {
  if (!content || content.length === 0) return false;
  return content.some((block) => {
    if (typeof block !== 'object' || block === null) return false;
    const record = block as Record<string, unknown>;
    return (
      record['type'] === 'text' &&
      record['text'] === MEDIA_UNAVAILABLE_PLACEHOLDER
    );
  });
}

// A transient hydration failure (anything but 404/410) returns the raw
// reference block — an image-shaped block without string `data` — instead of
// the placeholder (DaemonSessionClient.hydrateBlock). Treat it as provisional
// degradation: the daemon still holds the blob, so a later hydrated snapshot
// upgrades the row back, while editing it must stay blocked.
export function contentHasUnhydratedMedia(
  content: readonly PromptContentBlock[] | undefined,
): boolean {
  if (!content || content.length === 0) return false;
  return content.some((block) => {
    if (typeof block !== 'object' || block === null) return false;
    const record = block as Record<string, unknown>;
    return (
      (record['type'] === 'image' && typeof record['data'] !== 'string') ||
      (record['type'] === 'resource' &&
        typeof record['attachmentId'] === 'string')
    );
  });
}

export function toStoreFiles(
  files: readonly PromptFile[] | undefined,
): Array<{ name: string; mimeType: string }> | undefined {
  if (!files || files.length === 0) return undefined;
  return files.map((file) => ({
    name: file.name,
    mimeType: file.media_type || 'text/plain',
  }));
}
