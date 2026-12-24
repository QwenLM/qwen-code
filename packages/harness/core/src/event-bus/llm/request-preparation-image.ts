/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  ModelImageBlock,
  ModelInputContentBlock,
  ModelStreamMessage,
} from '../../provider/modelStreamRequest.js';
import { ModelImageUtils } from '../../provider/utils/modelImageUtils.js';
import {
  decodeBase64ImageData,
  detectSupportedImageFormatFromBuffer,
} from '../../utils/imageReader.js';
import { resolveSessionImagePath } from '../../utils/session-images.js';

function isImageContentMessage(
  message: ModelStreamMessage,
): message is Extract<ModelStreamMessage, { role: 'user' | 'tool' }> & {
  content: readonly ModelInputContentBlock[];
} {
  return (
    (message.role === 'user' || message.role === 'tool') &&
    Array.isArray(message.content)
  );
}

export function hasImageBlocks(messages: readonly ModelStreamMessage[]): boolean {
  return messages.some(
    (message) => isImageContentMessage(message) &&
      message.content.some((block) => block.type === 'image'),
  );
}

async function isStoredImage(directory: string, sourcePath: string): Promise<boolean> {
  // 文件必须在会话图片目录内，并且文件头能识别为支持的图片格式。
  const file = await resolveSessionImagePath(directory, sourcePath);
  if (!file) return false;
  try {
    const handle = await open(file, 'r');
    try {
      const header = Buffer.alloc(12);
      const { bytesRead } = await handle.read(header, 0, header.length, 0);
      return Boolean(detectSupportedImageFormatFromBuffer(header.subarray(0, bytesRead)));
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function storeFallbackImage(
  directory: string,
  data: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const bytes = decodeBase64ImageData(data);
  const mediaType = detectSupportedImageFormatFromBuffer(bytes);
  if (!mediaType) return undefined;
  // 相同的图片数据会得到相同的文件名，可以直接复用磁盘上的文件。
  const digest = createHash('sha256').update(bytes).digest('hex');
  const sourcePath = `fallback-${digest}.${mediaType.slice('image/'.length)}`;
  if (await isStoredImage(directory, sourcePath)) return sourcePath;

  await mkdir(directory, { recursive: true });
  // 先写完再改成正式文件名，其他请求就不会读到只写了一半的图片。
  const temporaryPath = path.join(directory, `${randomUUID()}.tmp`);
  try {
    await writeFile(temporaryPath, bytes, { flag: 'wx', signal });
    signal.throwIfAborted();
    await rename(temporaryPath, path.join(directory, sourcePath));
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return sourcePath;
}

async function prepareImageBlock(
  block: ModelImageBlock,
  directory: string,
  signal: AbortSignal,
): Promise<ModelImageBlock> {
  // base64 图片和 data URL 都可以写成文件。HTTP(S) URL 直接写进占位文本。
  const projected = ModelImageUtils.resolve(block.source, true);
  const sourcePath = block.source.type === 'base64' ? block.source.sourcePath : undefined;
  // 先保留一份没有 sourcePath 的图片块。找不到文件或写盘失败时，
  // 后面就会生成不带路径的占位文本，避免把无效路径交给模型。
  const original = block.source.type === 'base64' && sourcePath
    ? {
        ...block,
        source: {
          type: 'base64' as const,
          data: block.source.data,
          mediaType: block.source.mediaType,
        },
      }
    : block;
  if (projected?.type !== 'base64') return original;

  try {
    signal.throwIfAborted();
    const stored = sourcePath && await isStoredImage(directory, sourcePath)
      ? sourcePath
      : await storeFallbackImage(directory, projected.data, signal);
    signal.throwIfAborted();
    return stored
      ? { ...block, source: { ...projected, sourcePath: stored } }
      : original;
  } catch {
    signal.throwIfAborted();
    return original;
  }
}

/**
 * 检查用户消息和工具结果里的图片。需要文件路径时，优先使用会话目录里已有的图片，
 * 找不到就用消息中的图片数据写一个文件。返回的消息会带上可用的路径，供本次请求生成占位文本。
 */
export async function prepareImageFallbackMessages(
  messages: readonly ModelStreamMessage[],
  directory: string,
  signal: AbortSignal,
): Promise<ModelStreamMessage[]> {
  const prepared: ModelStreamMessage[] = [];
  for (const message of messages) {
    if (!isImageContentMessage(message) || !message.content.some((block) => block.type === 'image')) {
      prepared.push(message);
      continue;
    }
    const content: ModelInputContentBlock[] = [];
    for (const block of message.content) {
      content.push(
        block.type === 'image'
          ? await prepareImageBlock(block, directory, signal)
          : block,
      );
    }
    prepared.push({ ...message, content });
  }
  return prepared;
}
