/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import * as actualNodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Part } from '@google/genai';
import mime from 'mime/lite';
import sharp from 'sharp';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import type { Config } from '../config/config.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import {
  processSingleFileContent,
  type ProcessSingleFileContentOptions,
} from './fileUtils.js';

vi.mock('mime/lite', () => ({
  default: { getType: vi.fn() },
  getType: vi.fn(),
}));

const mockMimeGetType = mime.getType as Mock;

// A real, decodable two-frame GIF.
const TWO_FRAME_GIF = Buffer.from(
  '47494638396101000100800000000000ffffff21f90400010000002c000000000100010000020244010021f90400010000002c00000000010001000002024c01003b',
  'hex',
);

describe('fileUtils oversized GIF downscaling', () => {
  let tempRootDir: string;

  const fsService = new StandardFileSystemService();

  const mockConfig = {
    getTruncateToolOutputThreshold: () => 2500,
    getTruncateToolOutputLines: () => 500,
    getTargetDir: () => tempRootDir,
    getModel: () => 'qwen3.5-plus',
    getContentGeneratorConfig: () => ({
      modalities: { image: true, video: true },
    }),
    getFileSystemService: () => fsService,
    getToolRegistry: () => ({
      getFunctionDeclarations: () => [
        { name: 'read_file' },
        { name: 'tool_search' },
      ],
      getDeferredToolSummary: () => [{ name: 'zoom_image' }],
      getCodeModeBindingPlan: () => ({
        bindings: [{ name: 'zoom_image' }],
        collisions: [],
      }),
    }),
  } as unknown as Config;

  const noModalities = {
    ...mockConfig,
    getContentGeneratorConfig: () => ({ modalities: {} }),
  } as unknown as Config;

  // Writes a temp file behind a sticky mime lookup, then reads it.
  const readMedia = (
    name: string,
    data: string | Buffer,
    mimeType: string | null,
    config: Config = mockConfig,
    options?: ProcessSingleFileContentOptions,
  ) => {
    const filePath = path.join(tempRootDir, name);
    actualNodeFs.writeFileSync(filePath, data);
    mockMimeGetType.mockReturnValue(mimeType);
    return processSingleFileContent(filePath, config, options);
  };

  beforeEach(() => {
    tempRootDir = actualNodeFs.mkdtempSync(
      path.join(os.tmpdir(), 'fileUtils-gif-test-'),
    );
  });

  afterEach(() => {
    actualNodeFs.rmSync(tempRootDir, { recursive: true, force: true });
  });

  it('downscales an oversized GIF to the visual budget (#20115)', async () => {
    const oversizedGif = await sharp({
      create: {
        width: 4618,
        height: 3268,
        channels: 3,
        background: '#336699',
      },
    })
      .gif()
      .toBuffer();

    const result = await readMedia('HY3020e-1.gif', oversizedGif, 'image/gif');

    expect(result.error).toBeUndefined();
    const parts = result.llmContent as Part[];
    expect(Array.isArray(parts)).toBe(true);
    expect(parts[0]).toEqual({
      text: expect.stringContaining('source: 4618x3268.'),
    });
    const inline = parts[1]?.inlineData;
    expect(inline?.mimeType).toBe('image/jpeg');
    expect(inline?.displayName).toBe('HY3020e-1.gif');
    const metadata = await sharp(
      Buffer.from(inline!.data!, 'base64'),
    ).metadata();
    expect(metadata.width).toBeLessThanOrEqual(1568);
    expect(metadata.height).toBeLessThanOrEqual(1568);
    expect(
      Math.ceil(metadata.width! / 28) * Math.ceil(metadata.height! / 28),
    ).toBeLessThanOrEqual(1568);
    expect(metadata.width! / metadata.height!).toBeCloseTo(4618 / 3268, 1);
  });

  it('downscales an oversized animated GIF to its first frame (#20115)', async () => {
    const twoFrameOversizedGif = await sharp(TWO_FRAME_GIF, {
      animated: true,
    })
      .resize(2000, 2000, { fit: 'fill' })
      .gif()
      .toBuffer();

    const result = await readMedia(
      'big-anim.gif',
      twoFrameOversizedGif,
      'image/gif',
    );

    expect(result.error).toBeUndefined();
    const parts = result.llmContent as Part[];
    expect(Array.isArray(parts)).toBe(true);
    expect(parts[0]).toEqual({
      text: expect.stringContaining(
        'source: 2000x2000 (first frame of animated GIF).',
      ),
    });
    const inline = parts[1]?.inlineData;
    expect(inline?.mimeType).toBe('image/jpeg');
    expect(inline?.displayName).toBe('big-anim.gif');
    const metadata = await sharp(
      Buffer.from(inline!.data!, 'base64'),
    ).metadata();
    expect(metadata.width).toBeLessThanOrEqual(1568);
    expect(metadata.height).toBeLessThanOrEqual(1568);
    expect(
      Math.ceil(metadata.width! / 28) * Math.ceil(metadata.height! / 28),
    ).toBeLessThanOrEqual(1568);
    expect(metadata.width! / metadata.height!).toBeCloseTo(1, 1);
  });

  it('keeps oversized GIF bytes verbatim when preserveUnsupportedImage is set', async () => {
    const oversizedGif = await sharp({
      create: {
        width: 2000,
        height: 2000,
        channels: 3,
        background: '#336699',
      },
    })
      .gif()
      .toBuffer();

    const result = await readMedia(
      'bridge-large.gif',
      oversizedGif,
      'image/gif',
      noModalities,
      { preserveUnsupportedImage: true },
    );

    expect(result.llmContent).toEqual({
      inlineData: {
        data: oversizedGif.toString('base64'),
        mimeType: 'image/gif',
        displayName: 'bridge-large.gif',
      },
    });
  });
});
