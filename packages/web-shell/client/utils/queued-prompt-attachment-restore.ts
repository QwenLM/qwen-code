import type { PromptFile, PromptImage } from '../adapters/promptTypes';

export interface ComposerAttachmentSnapshot {
  readonly images: readonly PromptImage[];
  readonly files: readonly PromptFile[];
}

export interface MissingPromptAttachments {
  readonly images: PromptImage[];
  readonly files: PromptFile[];
}

function imageMatches(left: PromptImage, right: PromptImage): boolean {
  return (
    left === right ||
    (left.media_type === right.media_type && left.data === right.data)
  );
}

function fileMatches(left: PromptFile, right: PromptFile): boolean {
  if (left === right) return true;
  if (left.attachmentId || right.attachmentId) {
    return left.attachmentId === right.attachmentId;
  }
  if (left.name !== right.name || left.media_type !== right.media_type) {
    return false;
  }
  if (left.text !== undefined || right.text !== undefined) {
    return left.text === right.text;
  }
  if (left.data || right.data) return left.data === right.data;
  return left.size === right.size;
}

export function takeMissingPromptAttachments(
  prompts: readonly {
    readonly images?: readonly PromptImage[];
    readonly files?: readonly PromptFile[];
  }[],
  current: ComposerAttachmentSnapshot | undefined,
): MissingPromptAttachments {
  const promptImages = prompts.flatMap((prompt) => prompt.images ?? []);
  const promptFiles = prompts.flatMap((prompt) => prompt.files ?? []);
  if (!current) {
    return { images: promptImages, files: promptFiles };
  }
  const remainingImages = [...current.images];
  const missingImages: PromptImage[] = [];
  for (const image of promptImages) {
    const index = remainingImages.findIndex((existing) =>
      imageMatches(existing, image),
    );
    if (index >= 0) {
      remainingImages.splice(index, 1);
      continue;
    }
    missingImages.push(image);
  }
  const remainingFiles = [...current.files];
  const missingFiles: PromptFile[] = [];
  for (const file of promptFiles) {
    const index = remainingFiles.findIndex((existing) =>
      fileMatches(existing, file),
    );
    if (index >= 0) {
      remainingFiles.splice(index, 1);
      continue;
    }
    missingFiles.push(file);
  }
  return { images: missingImages, files: missingFiles };
}
