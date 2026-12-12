/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import type { Metadata, SharpConstructor } from 'sharp';
import { sniffFileKind } from './binary-content.js';

const IMAGE_VIEW_MAX_EDGE = 1568;
const IMAGE_VIEW_MAX_PATCHES = 1568;
const IMAGE_PATCH_SIZE = 28;
const IMAGE_MAX_UPSCALE = 8;
const IMAGE_JPEG_QUALITY = 92;
export const IMAGE_MAX_SOURCE_BYTES = 100 * 1024 * 1024;
const IMAGE_MAX_OUTPUT_BYTES = 9 * 1024 * 1024;
const SUPPORTED_IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp']);
// The mime projection of SUPPORTED_IMAGE_FORMATS: edit the two together.
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export interface NormalizedRegion {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface ImageView {
  bytes: Buffer;
  mimeType: 'image/jpeg';
  sourceWidth: number;
  sourceHeight: number;
  selectedWidth: number;
  selectedHeight: number;
  outputWidth: number;
  outputHeight: number;
}

interface ImageSize {
  width: number;
  height: number;
}

interface PreparedImage {
  bytes: Buffer;
  metadata: Metadata;
  sharp: SharpConstructor;
}

export type ImageViewErrorCode =
  | 'renderer_unavailable'
  | 'file_not_found'
  | 'target_is_directory'
  | 'target_not_regular_file'
  | 'source_too_large'
  | 'unsupported_image'
  | 'animated_image'
  | 'decode_failed'
  | 'output_too_large';

export class ImageViewError extends Error {
  constructor(
    readonly code: ImageViewErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The metadata fields `orientedSize` depends on.
 *
 * sharp >= 0.34 always provides them, but older releases that may still be
 * installed for compatibility with legacy hosts (for example sharp 0.32.x,
 * the last series whose prebuilt libvips loads on glibc 2.17 systems such
 * as AliOS 7) omit `autoOrient`, so it is optional here even though sharp's
 * current type declarations mark it as required.
 */
export interface OrientableMetadata {
  width?: number;
  height?: number;
  orientation?: number;
  autoOrient?: ImageSize;
}

/**
 * Computes the size of the image after applying EXIF orientation.
 *
 * Prefers `metadata.autoOrient` (sharp >= 0.34). When that field is
 * missing (sharp < 0.34), derives the oriented size from the stored
 * dimensions and the EXIF orientation tag instead: orientations 5-8 swap
 * the stored axes.
 */
export function orientedSize(metadata: OrientableMetadata): ImageSize {
  const autoOrient = metadata.autoOrient;
  if (autoOrient) {
    return { width: autoOrient.width, height: autoOrient.height };
  }
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  const orientation = metadata.orientation ?? 0;
  return orientation >= 5 && orientation <= 8
    ? { width: height, height: width }
    : { width, height };
}

export function fitsVisualBudget({ width, height }: ImageSize): boolean {
  return (
    width <= IMAGE_VIEW_MAX_EDGE &&
    height <= IMAGE_VIEW_MAX_EDGE &&
    Math.ceil(width / IMAGE_PATCH_SIZE) *
      Math.ceil(height / IMAGE_PATCH_SIZE) <=
      IMAGE_VIEW_MAX_PATCHES
  );
}

export function boundedSize(
  width: number,
  height: number,
  maxUpscale: number,
): ImageSize {
  const widthIsLongEdge = width >= height;
  const maxLongEdge = Math.min(
    IMAGE_VIEW_MAX_EDGE,
    Math.max(width, height) * maxUpscale,
  );
  let low = 1;
  let high = maxLongEdge;
  let best: ImageSize = { width: 1, height: 1 };

  while (low <= high) {
    const longEdge = Math.floor((low + high) / 2);
    const candidate = widthIsLongEdge
      ? {
          width: longEdge,
          height: Math.max(1, Math.round((height / width) * longEdge)),
        }
      : {
          width: Math.max(1, Math.round((width / height) * longEdge)),
          height: longEdge,
        };
    if (fitsVisualBudget(candidate)) {
      best = candidate;
      low = longEdge + 1;
    } else {
      high = longEdge - 1;
    }
  }

  return best;
}

async function loadSharp(): Promise<SharpConstructor> {
  let sharp: SharpConstructor;
  try {
    sharp = (await import('sharp')).default;
  } catch {
    throw new ImageViewError(
      'renderer_unavailable',
      'Image rendering is unavailable because the "sharp" image module could not be loaded.',
    );
  }
  return sharp;
}

async function prepareImage(
  filePath: string,
  signal: AbortSignal,
): Promise<PreparedImage> {
  signal.throwIfAborted();
  // Load the renderer before any file-level check: an unavailable sharp keeps
  // priority over `file_not_found`, so a host without the native binary still
  // reports the recoverable error (zoom-image.sharp-failure.test.ts).
  await loadSharp();

  let stats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stats = await fs.stat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ImageViewError(
        'file_not_found',
        `Image file not found: ${filePath}`,
      );
    }
    throw error;
  }
  if (stats.isDirectory()) {
    throw new ImageViewError(
      'target_is_directory',
      `Image path is a directory: ${filePath}`,
    );
  }
  if (!stats.isFile()) {
    throw new ImageViewError(
      'target_not_regular_file',
      `Image path is not a regular file: ${filePath}`,
    );
  }
  if (stats.size > IMAGE_MAX_SOURCE_BYTES) {
    throw new ImageViewError(
      'source_too_large',
      `Image file exceeds the 100 MB source limit: ${filePath}`,
    );
  }

  return prepareImageBuffer(
    await fs.readFile(filePath, { signal }),
    filePath,
    signal,
  );
}

async function prepareImageBuffer(
  bytes: Buffer,
  label: string,
  signal: AbortSignal,
): Promise<PreparedImage> {
  signal.throwIfAborted();
  const sharp = await loadSharp();
  if (bytes.length > IMAGE_MAX_SOURCE_BYTES) {
    throw new ImageViewError(
      'source_too_large',
      `Image exceeds the 100 MB source limit: ${label}`,
    );
  }

  let metadata: Metadata;
  try {
    metadata = await sharp(bytes, {
      failOn: 'error',
      limitInputPixels: true,
    }).metadata();
  } catch {
    signal.throwIfAborted();
    throw new ImageViewError(
      'decode_failed',
      `Failed to decode image (may be corrupt or not a static PNG, JPEG, or WebP): ${label}`,
    );
  }
  signal.throwIfAborted();

  if (!SUPPORTED_IMAGE_FORMATS.has(metadata.format)) {
    throw new ImageViewError(
      'unsupported_image',
      `Unsupported image. Expected a static PNG, JPEG, or WebP image: ${label}`,
    );
  }
  if ((metadata.pages ?? 1) > 1) {
    throw new ImageViewError(
      'animated_image',
      `Only static images are supported: ${label}`,
    );
  }

  return { bytes, metadata, sharp };
}

async function renderImageView(
  label: string,
  prepared: PreparedImage,
  selection: { left: number; top: number; width: number; height: number },
  outputSize: ImageSize,
  signal: AbortSignal,
): Promise<ImageView> {
  const { bytes, metadata, sharp } = prepared;
  const sourceSize = orientedSize(metadata);
  let output: Buffer;
  try {
    // `.rotate()` without an angle applies the EXIF orientation on every
    // supported sharp release, including sharp < 0.33 where the
    // `autoOrient` constructor option does not exist yet.
    output = await sharp(bytes, {
      failOn: 'error',
      limitInputPixels: true,
    })
      .rotate()
      .extract(selection)
      .resize(outputSize.width, outputSize.height, {
        fit: 'fill',
        kernel: sharp.kernel.lanczos3,
      })
      .flatten({ background: '#ffffff' })
      .jpeg({
        quality: IMAGE_JPEG_QUALITY,
        chromaSubsampling: '4:4:4',
      })
      .toBuffer();
  } catch {
    signal.throwIfAborted();
    throw new ImageViewError(
      'decode_failed',
      `Failed to render image overview: ${label}`,
    );
  }
  signal.throwIfAborted();
  if (output.length > IMAGE_MAX_OUTPUT_BYTES) {
    throw new ImageViewError(
      'output_too_large',
      `Rendered image exceeds the 9 MB output limit: ${label}`,
    );
  }

  return {
    bytes: output,
    mimeType: 'image/jpeg',
    sourceWidth: sourceSize.width,
    sourceHeight: sourceSize.height,
    selectedWidth: selection.width,
    selectedHeight: selection.height,
    outputWidth: outputSize.width,
    outputHeight: outputSize.height,
  };
}

/**
 * Render the whole (oriented) frame under the shared visual budget. Both the
 * file and the in-memory entry point below use it, so `read_file` and an MCP
 * tool result cannot drift apart on overview geometry.
 */
async function renderFullFrameView(
  label: string,
  prepared: PreparedImage,
  signal: AbortSignal,
): Promise<ImageView> {
  const { width: sourceWidth, height: sourceHeight } = orientedSize(
    prepared.metadata,
  );
  return renderImageView(
    label,
    prepared,
    { left: 0, top: 0, width: sourceWidth, height: sourceHeight },
    boundedSize(sourceWidth, sourceHeight, 1),
    signal,
  );
}

/**
 * The mime of an image the renderer can bound, read from its magic bytes
 * (the first 12 are enough), or null. Callers decide from this rather than
 * from a declared label, which can be missing, mis-cased or simply wrong.
 */
export function sniffBoundableImageMime(header: Buffer): string | null {
  const kind = sniffFileKind(header, '', '', '');
  return kind.magicMatched && SUPPORTED_IMAGE_MIME_TYPES.has(kind.mimeType)
    ? kind.mimeType
    : null;
}

/**
 * Bound an in-memory image (an MCP tool result, say) to the same visual budget
 * `read_file` applies. Returns null when the image already fits, so small
 * images keep their original bytes, format and alpha channel.
 *
 * `maxBytes` is the caller's inline byte ceiling. Fitting the visual budget
 * says nothing about file size — a 1200x800 PNG carrying a large ancillary
 * chunk fits the geometry and still outweighs the ceiling — so a caller that
 * would otherwise drop the part passes its ceiling here and gets a re-encode
 * instead. Omit it to keep "fits" purely visual, as `read_file` does.
 */
export async function boundImageBuffer(
  bytes: Buffer,
  label: string,
  signal: AbortSignal,
  maxBytes?: number,
): Promise<ImageView | null> {
  const prepared = await prepareImageBuffer(bytes, label, signal);
  if (
    fitsVisualBudget(orientedSize(prepared.metadata)) &&
    (maxBytes === undefined || prepared.bytes.length <= maxBytes)
  ) {
    return null;
  }
  return renderFullFrameView(label, prepared, signal);
}

export async function renderImageOverview(
  filePath: string,
  signal: AbortSignal,
): Promise<ImageView> {
  const prepared = await prepareImage(filePath, signal);
  return renderFullFrameView(filePath, prepared, signal);
}

export async function renderImageBufferOverview(
  bytes: Buffer,
  label: string,
  signal: AbortSignal,
): Promise<ImageView> {
  const prepared = await prepareImageBuffer(bytes, label, signal);
  return renderFullFrameView(label, prepared, signal);
}

export async function renderNormalizedImageCrop(
  filePath: string,
  region: NormalizedRegion,
  signal: AbortSignal,
): Promise<ImageView> {
  const prepared = await prepareImage(filePath, signal);
  const { width: sourceWidth, height: sourceHeight } = orientedSize(
    prepared.metadata,
  );
  const left = Math.min(
    sourceWidth - 1,
    Math.max(0, Math.floor((region.x1 / 1000) * sourceWidth)),
  );
  const top = Math.min(
    sourceHeight - 1,
    Math.max(0, Math.floor((region.y1 / 1000) * sourceHeight)),
  );
  const right = Math.min(
    sourceWidth,
    Math.max(left + 1, Math.ceil((region.x2 / 1000) * sourceWidth)),
  );
  const bottom = Math.min(
    sourceHeight,
    Math.max(top + 1, Math.ceil((region.y2 / 1000) * sourceHeight)),
  );
  const selectedWidth = right - left;
  const selectedHeight = bottom - top;
  const outputSize = boundedSize(
    selectedWidth,
    selectedHeight,
    IMAGE_MAX_UPSCALE,
  );

  return renderImageView(
    filePath,
    prepared,
    { left, top, width: selectedWidth, height: selectedHeight },
    outputSize,
    signal,
  );
}
