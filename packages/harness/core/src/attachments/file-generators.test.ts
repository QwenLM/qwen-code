/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createToolFileStateCache,
  isFullFileRead,
} from '../utils/fileStateCache.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseAtMentionedPaths,
  processAtMentionedFiles,
  generateFileAttachment,
  getChangedFiles,
} from './generators/file-generators.js';
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from '../utils/fileStateCache.js';
import {
  MAX_OUTPUT_SIZE,
  DEFAULT_MAX_LINES_TEXT_FILE,
  IMAGE_TARGET_RAW_SIZE,
  MAX_READ_TOKENS,
} from '../utils/constants.js';
import { readTextFileWithLimits } from '../tools/read-file.js';
import { createAttachmentMessage } from './factory.js';
import { normalizeAttachmentsForAPI } from './normalize.js';
import {
  CHANGED_FILE_SNIPPET_MAX_BYTES,
  CHANGED_FILES_TOTAL_MAX_BYTES,
} from './changed-file-limits.js';
import { readPDF } from '../utils/pdf.js';
import { snapshotAttachmentDeltaState } from './transcript-state.js';
import { Config } from '../config/config.js';
import {
  DEFAULT_CONFIG_PARAMETERS,
  makeFakeConfig,
} from '../test-utils/config.js';

import { testListedModel } from '../test-utils/listed-model.js';
import type { AttachmentToolUseContext } from './types.js';
import { createJpegBuffer, createPngBuffer } from '../test-utils/index.js';

vi.mock('../utils/pdf.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/pdf.js')>()),
  readPDF: vi.fn().mockRejectedValue(new Error('PDF read failed')),
}));

function createCtx(cwd: string): AttachmentToolUseContext {
  return {
    fileReadState: createToolFileStateCache(),
    readFileState: createFileStateCacheWithSizeLimit(
      READ_FILE_STATE_CACHE_SIZE,
    ),
    cwd,
    loadedNestedMemoryPaths: new Set(),
    sentSkillFingerprints: new Map(),
    pendingHookOutputs: [],
    pendingHookAttachments: [],
    postCompactCandidates: null,
    announcedMcpInstructionServers: new Set(),
    announcedLazyMcpTools: new Set(),
    announcedAgentTypes: new Set(),
    seenSessionStartHookOutputs: new Set(),
  };
}

// ── parseAtMentionedPaths ──────────────────────────────────────────────────

describe('parseAtMentionedPaths()', () => {
  const cwd = '/home/user/project';

  it('parses absolute @path', () => {
    const paths = parseAtMentionedPaths('look at @/src/main.ts please', cwd);
    expect(paths).toEqual(['/src/main.ts']);
  });

  it('parses relative @./path', () => {
    const paths = parseAtMentionedPaths('check @./utils.ts', cwd);
    expect(paths).toEqual([`${cwd}/utils.ts`]);
  });

  it('parses quoted @"path with spaces"', () => {
    const paths = parseAtMentionedPaths('@"my file.ts"', cwd);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toContain('my file.ts');
  });

  it('returns [] when no @mentions', () => {
    const paths = parseAtMentionedPaths('fix the bug please', cwd);
    expect(paths).toEqual([]);
  });

  it('deduplicates multiple @mentions of same file', () => {
    // The function itself doesn't deduplicate — processAtMentionedFiles does
    const paths = parseAtMentionedPaths('@/src/a.ts and @/src/a.ts again', cwd);
    expect(paths).toEqual(['/src/a.ts', '/src/a.ts']);
  });

  it('parses multiple different @mentions', () => {
    const paths = parseAtMentionedPaths('@/src/a.ts and @./b.ts', cwd);
    expect(paths).toHaveLength(2);
    expect(paths[0]).toBe('/src/a.ts');
    expect(paths[1]).toBe(`${cwd}/b.ts`);
  });

  it('parses bare filename with extension like @tsconfig.json', () => {
    const paths = parseAtMentionedPaths('check @tsconfig.json please', cwd);
    expect(paths).toEqual([`${cwd}/tsconfig.json`]);
  });

  it('parses bare filename with path like @src/index.ts', () => {
    const paths = parseAtMentionedPaths('look at @src/index.ts', cwd);
    expect(paths).toEqual([`${cwd}/src/index.ts`]);
  });

  it('accepts bare exact names', () => {
    expect(parseAtMentionedPaths('@Data @README @src', cwd)).toEqual([
      `${cwd}/Data`,
      `${cwd}/README`,
      `${cwd}/src`,
    ]);
  });

  it('ignores emails, embedded mentions and escaped mentions', () => {
    expect(
      parseAtMentionedPaths(
        String.raw`user@example.com x@src/a.ts \@src/a.ts`,
        cwd,
      ),
    ).toEqual([]);
  });

  it('parses ranges and punctuation without changing the path', () => {
    expect(
      parseAtMentionedPaths('查看。@src/a.ts#L2-4, @"my file.ts#L1"', cwd),
    ).toEqual([`${cwd}/src/a.ts`, `${cwd}/my file.ts`]);
    expect(parseAtMentionedPaths('@a.ts#L0 @a.ts#L4-2', cwd)).toEqual([]);
  });

  it('expands home paths without expanding named users', () => {
    expect(
      parseAtMentionedPaths('@~ @~/src/../a.ts @~other/a.ts', cwd),
    ).toEqual([
      path.resolve(os.homedir()),
      path.resolve(os.homedir(), 'a.ts'),
      path.resolve(cwd, '~other/a.ts'),
    ]);
  });
});

// ── generateFileAttachment ─────────────────────────────────────────────────

describe('generateFileAttachment()', () => {
  let tempRootDir: string;
  let ctx: AttachmentToolUseContext;

  beforeEach(async () => {
    vi.mocked(readPDF).mockReset();
    vi.mocked(readPDF).mockRejectedValue(new Error('PDF read failed'));

    const realTmp = await fsp.realpath(os.tmpdir());
    tempRootDir = await fsp.mkdtemp(
      path.join(realTmp, 'file-attachment-root-'),
    );
    ctx = createCtx(tempRootDir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (fs.existsSync(tempRootDir)) {
      await fsp.rm(tempRootDir, { recursive: true, force: true });
    }
  });

  it('never resolves annotations through similarly named files', async () => {
    await fsp.mkdir(path.join(tempRootDir, 'src'));
    await fsp.writeFile(
      path.join(tempRootDir, 'src', 'UserData.java'),
      'wrong',
    );
    await fsp.writeFile(
      path.join(tempRootDir, 'src', 'DataHelper.java'),
      'wrong',
    );
    expect(
      await processAtMentionedFiles('使用 @Data @Builder @Service', ctx),
    ).toEqual([]);
    await fsp.writeFile(path.join(tempRootDir, 'Data'), 'exact data');
    expect(await processAtMentionedFiles('@Data @Data', ctx)).toEqual([
      expect.objectContaining({ type: 'file', content: 'exact data' }),
    ]);
  });

  it('reads quoted filenames and bare directories as separate attachments', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'a b.txt'), 'quoted content');
    await fsp.mkdir(path.join(tempRootDir, 'src'));
    await fsp.writeFile(path.join(tempRootDir, 'src', 'index.ts'), 'source');
    expect(await processAtMentionedFiles('@"a b.txt" @src', ctx)).toEqual([
      expect.objectContaining({ type: 'file', content: 'quoted content' }),
      expect.objectContaining({
        type: 'directory',
        content: expect.stringContaining('index.ts'),
      }),
    ]);
  });

  it('preserves other files when a PDF read throws', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'first.txt'), 'first');
    await fsp.writeFile(path.join(tempRootDir, 'broken.pdf'), '%PDF');
    await fsp.writeFile(path.join(tempRootDir, 'last.txt'), 'last');
    vi.mocked(readPDF).mockRejectedValueOnce(new Error('PDF read failed'));
    expect(
      await processAtMentionedFiles('@first.txt @broken.pdf @last.txt', ctx),
    ).toEqual([
      expect.objectContaining({ type: 'file', content: 'first' }),
      expect.objectContaining({ type: 'file', pdfError: 'PDF read failed' }),
      expect.objectContaining({ type: 'file', content: 'last' }),
    ]);
  });

  it('preserves registered agent precedence and allows explicit file paths', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'reviewer'), 'file content');
    const agents = new Set(['reviewer']);
    expect(await processAtMentionedFiles('@reviewer', ctx, agents)).toEqual([]);
    expect(await processAtMentionedFiles('@./reviewer', ctx, agents)).toEqual([
      expect.objectContaining({ type: 'file', content: 'file content' }),
    ]);
  });

  it('honors Read deny rules for bare names and line ranges', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'Data'), 'denied content');
    ctx.permissionPaths = {
      rules: { allow: {}, deny: { session: ['Read(Data)'] }, ask: {} },
      additionalDirectories: [],
    };
    expect(await processAtMentionedFiles('@Data @Data#L1', ctx)).toEqual([]);
    expect(ctx.fileReadState.size).toBe(0);
  });

  it('reads separate line ranges and does not cache a partial read as a full file', async () => {
    const filename = path.join(tempRootDir, 'a.ts');
    await fsp.writeFile(filename, 'one\ntwo\nthree\nfour');
    const attachments = await processAtMentionedFiles(
      '@a.ts#L2-3 @a.ts#L2-3 @a.ts#L4',
      ctx,
    );
    expect(attachments).toEqual([
      expect.objectContaining({
        type: 'file',
        content: 'two\nthree',
        offset: 2,
        limit: 2,
      }),
      expect.objectContaining({
        type: 'file',
        content: 'four',
        offset: 4,
        limit: 1,
      }),
    ]);
    expect(isFullFileRead(ctx.fileReadState.get(filename)!)).toBe(false);
    expect(await processAtMentionedFiles('@a.ts', ctx)).toEqual([
      expect.objectContaining({
        type: 'file',
        content: 'one\ntwo\nthree\nfour',
      }),
    ]);
    expect(isFullFileRead(ctx.fileReadState.get(filename)!)).toBe(true);
  });

  it('reads a normal text file', async () => {
    const filePath = path.join(tempRootDir, 'small.txt');
    await fsp.writeFile(filePath, 'hello\nworld');

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toMatchObject({
      type: 'file',
      filename: filePath,
      content: 'hello\nworld',
      displayPath: 'small.txt',
    });
  });

  it.each([false, true])(
    'uses a deduplication notice only for a complete baseline (partial=%s)',
    async (partial) => {
      const filePath = path.join(tempRootDir, 'dedup.txt');
      await fsp.writeFile(filePath, 'complete');
      await generateFileAttachment(filePath, 'at-mention', ctx);
      if (partial) {
        const state = ctx.fileReadState.get(filePath)!;
        ctx.fileReadState.set(filePath, { ...state, isPartialView: true });
      }
      const next = await generateFileAttachment(filePath, 'at-mention', ctx);
      expect(next?.type).toBe(partial ? 'file' : 'already_read_file');
      expect(isFullFileRead(ctx.fileReadState.get(filePath)!)).toBe(true);
    },
  );

  it('skips non-PDF @mentions larger than the Read size limit', async () => {
    const filePath = path.join(tempRootDir, 'large.txt');
    await fsp.writeFile(filePath, Buffer.alloc(MAX_OUTPUT_SIZE + 1, 'a'));

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toBeNull();
  });

  it('reads @mentioned images larger than the text Read size limit', async () => {
    const filePath = path.join(tempRootDir, 'large.png');
    const imageBuffer = await createPngBuffer(900, 900);
    expect(imageBuffer.length).toBeGreaterThan(MAX_OUTPUT_SIZE);
    expect(imageBuffer.length).toBeLessThan(IMAGE_TARGET_RAW_SIZE);
    await fsp.writeFile(filePath, imageBuffer);

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    if (attachment?.type !== 'image_file') {
      throw new Error(
        `Expected image_file attachment, got ${attachment?.type}`,
      );
    }
    expect(attachment.filename).toBe(filePath);
    expect(attachment.mediaType).toMatch(/^image\//);
    expect(attachment.originalSize).toBe(imageBuffer.length);
    expect(attachment.base64).toBe(imageBuffer.toString('base64'));
  });

  it('returns an explicit attachment when an @mentioned image is truncated', async () => {
    const filePath = path.join(tempRootDir, 'truncated.jpg');
    const completeJpeg = await createJpegBuffer(10, 10);
    await fsp.writeFile(filePath, completeJpeg.subarray(0, -2));

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toMatchObject({
      type: 'invalid_image_file',
      filename: filePath,
      displayPath: 'truncated.jpg',
    });
    if (attachment?.type !== 'invalid_image_file') {
      throw new Error(`Expected invalid_image_file, got ${attachment?.type}`);
    }
    expect(attachment.reason).toContain('Invalid or unsupported image data');
  });

  it('returns a compact reference for compact-mode files over the Read size limit', async () => {
    const filePath = path.join(tempRootDir, 'large.log');
    await fsp.writeFile(filePath, Buffer.alloc(MAX_OUTPUT_SIZE + 1, 'a'));

    const attachment = await generateFileAttachment(filePath, 'compact', ctx);

    expect(attachment).toEqual({
      type: 'compact_file_reference',
      filename: filePath,
      displayPath: 'large.log',
    });
  });

  it('delivers a token-limited page for a bare Chinese file mention', async () => {
    const filePath = path.join(tempRootDir, 'notes.txt');
    const lines = Array<string>(1_000).fill('中'.repeat(30));
    await fsp.writeFile(filePath, lines.join('\n'));

    const attachments = await processAtMentionedFiles('@notes.txt', ctx);
    const content = lines.slice(0, 702).join('\n');
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      type: 'file',
      content,
      truncated: true,
    });
    expect(JSON.stringify(attachments[0].toUserMessages())).toContain(
      'first 702 lines',
    );
    expect(ctx.readFileState.get(filePath)?.isPartialView).toBe(true);
    expect(ctx.fileReadState.get(filePath)?.isPartialView).toBe(true);
    expect(await processAtMentionedFiles('@notes.txt#L1-1000', ctx)).toEqual(
      [],
    );
    expect(await processAtMentionedFiles('@notes.txt#L703-704', ctx)).toEqual([
      expect.objectContaining({
        content: lines.slice(702, 704).join('\n'),
        offset: 703,
        limit: 2,
      }),
    ]);
  });

  it('falls back to the first 2000 lines when token validation overflows', async () => {
    const filePath = path.join(tempRootDir, 'dense.txt');
    const lines = Array.from(
      { length: DEFAULT_MAX_LINES_TEXT_FILE + 100 },
      (_, i) => `${String(i).padStart(4, '0')} ${'a'.repeat(43)}`,
    );
    await fsp.writeFile(filePath, lines.join('\n'));

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toMatchObject({
      type: 'file',
      filename: filePath,
      content: lines.slice(0, DEFAULT_MAX_LINES_TEXT_FILE).join('\n'),
      truncated: true,
      displayPath: 'dense.txt',
    });
    expect(ctx.fileReadState.get(filePath)?.isPartialView).toBe(true);
    expect(isFullFileRead(ctx.fileReadState.get(filePath)!)).toBe(false);
    expect(ctx.readFileState.get(filePath)?.isPartialView).toBe(true);
  });

  it('reports the attachment session through the real PDF path without an async session context', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'empty.pdf'), '');
    ctx.config = new Config({
      ...DEFAULT_CONFIG_PARAMETERS,
      targetDir: tempRootDir,
      sessionId: 'attachment-pdf-session',
    });
    const actual =
      await vi.importActual<typeof import('../utils/pdf.js')>(
        '../utils/pdf.js',
      );
    vi.mocked(readPDF).mockImplementationOnce(actual.readPDF);

    const attachments = await processAtMentionedFiles('@empty.pdf', ctx);

    expect(attachments).toHaveLength(1);

  });

  it('uses a PDF reference only when the PDF exceeds the inline page threshold', async () => {
    const filePath = path.join(tempRootDir, 'large.pdf');
    await fsp.writeFile(filePath, Buffer.from('%PDF-1.4'));
    vi.mocked(readPDF).mockResolvedValueOnce({
      type: 'reference',
      pageCount: 11,
      backend: 'wasm',
      originalSize: 8,
    });

    const attachment = await generateFileAttachment(
      filePath,
      'at-mention',
      ctx,
    );

    expect(attachment).toMatchObject({
      type: 'pdf_reference',
      filename: filePath,
      pageCount: 11,
      fileSize: 8,
      displayPath: 'large.pdf',
    });
  });

  it.each([true, false])(
    'renders a PDF attachment with a vision fallback (main=%s)',
    async (isMainAgent) => {
      const filename = path.join(tempRootDir, 'fallback.pdf');
      const outputDir = path.join(tempRootDir, 'fallback-pages');
      await fsp.writeFile(filename, '%PDF');
      await fsp.mkdir(outputDir);
      const firstPage = await createJpegBuffer(16, 16);
      const secondPage = await createJpegBuffer(24, 24);
      await fsp.writeFile(path.join(outputDir, 'page-1.jpg'), firstPage);
      await fsp.writeFile(path.join(outputDir, 'page-2.jpg'), secondPage);
      ctx.isMainAgent = isMainAgent;
      ctx.config = makeFakeConfig({
        targetDir: tempRootDir,
        cwd: tempRootDir,
        enableHooks: false,
      });
      const manager = ctx.config.getModelProviderManager();
      vi.spyOn(manager, 'getModel').mockResolvedValue(
        testListedModel('text-model', { is_vl: false }),
      );
      vi.spyOn(manager, 'isVisionSupportedWithFallback').mockResolvedValue(
        true,
      );
      vi.mocked(readPDF).mockResolvedValueOnce({
        type: 'images',
        backend: 'wasm',
        originalSize: 4,
        pageCount: 2,
        firstPage: 1,
        lastPage: 2,
        outputDir,
      });

      const [attachment] = await processAtMentionedFiles(
        '@fallback.pdf',
        ctx,
        undefined,
        undefined,
        'text-model',
      );

      expect(readPDF).toHaveBeenCalledWith(
        expect.objectContaining({ filePath: filename, mode: 'images' }),
        undefined,
        { source: 'attachment', config: ctx.config },
      );
      expect(attachment.toUserMessages()[0]?.content).toEqual([
        expect.objectContaining({ type: 'text' }),
        ...[firstPage, secondPage].map((page) => ({
          type: 'image',
          source: {
            type: 'base64',
            data: page.toString('base64'),
            mediaType: 'image/jpeg',
          },
        })),
      ]);
    },
  );

  it('delivers PDF text with page metadata and restores a partial view', async () => {
    const filename = path.join(tempRootDir, 'text.pdf');
    await fsp.writeFile(filename, '%PDF');
    vi.mocked(readPDF).mockResolvedValueOnce({
      type: 'text',
      backend: 'wasm',
      originalSize: 4,
      pageCount: 3,
      firstPage: 1,
      lastPage: 3,
      lastCompletePage: 1,
      truncated: true,
      nextPage: 2,
      content: '--- Page 1 ---\nhello\n[Continue with pages: "2-3"]',
    });
    const attachments = await processAtMentionedFiles(
      '@text.pdf',
      ctx,
      undefined,
      undefined,
      'text-model',
    );
    expect(readPDF).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'text' }),
      undefined,
      { source: 'attachment', config: ctx.config },
    );
    const attachment = attachments[0];
    expect(attachment).toMatchObject({
      type: 'file',
      pdf: { truncated: true, nextPage: 2 },
    });
    const restored = createCtx(tempRootDir);
    attachment.restoreAttachmentContext(restored);
    expect(restored.readFileState.get(filename)?.isPartialView).toBe(true);
    const messages = JSON.stringify(attachment.toUserMessages());
    expect(messages).toContain('Page 1');
    expect(messages).not.toContain('first 2000 lines');
  });

  it('keeps successful attachments when PDF exceeds the optional attachment budget', async () => {
    await fsp.writeFile(path.join(tempRootDir, 'slow.pdf'), '%PDF');
    await fsp.writeFile(path.join(tempRootDir, 'after.txt'), 'after');
    vi.mocked(readPDF).mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      throw new Error('PDF conversion failed');
    });
    const attachments = await processAtMentionedFiles(
      '@slow.pdf @after.txt',
      ctx,
      undefined,
      undefined,
      undefined,
      10,
    );
    expect(attachments).toMatchObject([
      { type: 'file', pdfError: 'PDF conversion failed' },
      { type: 'file', content: 'after' },
    ]);
    const restored = createCtx(tempRootDir);
    attachments[0].restoreAttachmentContext(restored);
    expect(restored.readFileState.has(path.join(tempRootDir, 'slow.pdf'))).toBe(
      false,
    );
  });

  it('does not cache the first PDF when a later PDF cancels the batch', async () => {
    const first = path.join(tempRootDir, 'first.pdf');
    await fsp.writeFile(first, '%PDF');
    await fsp.writeFile(path.join(tempRootDir, 'second.pdf'), '%PDF');
    const text = {
      type: 'text',
      backend: 'wasm',
      originalSize: 4,
      pageCount: 1,
      firstPage: 1,
      lastPage: 1,
      lastCompletePage: 1,
      truncated: false,
      nextPage: null,
      content: 'PDF text',
    } as const;
    const controller = new AbortController();
    vi.mocked(readPDF)
      .mockResolvedValueOnce(text)
      .mockImplementationOnce(async () => {
        controller.abort(new Error('cancel second PDF'));
        throw controller.signal.reason;
      });
    await expect(
      processAtMentionedFiles(
        '@first.pdf @second.pdf',
        ctx,
        undefined,
        controller.signal,
        'text',
      ),
    ).rejects.toThrow('cancel second PDF');
    expect(ctx.readFileState.has(first)).toBe(false);
    expect(ctx.fileReadState.has(first)).toBe(false);
    vi.mocked(readPDF).mockResolvedValueOnce(text);
    expect(
      await processAtMentionedFiles(
        '@first.pdf',
        ctx,
        undefined,
        undefined,
        'text',
      ),
    ).toMatchObject([{ type: 'file', content: 'PDF text' }]);
  });

  it('rolls back undelivered PDF caches and keeps only delivered PDF text', async () => {
    const first = path.join(tempRootDir, 'first.pdf');
    const second = path.join(tempRootDir, 'second.pdf');
    await fsp.writeFile(first, '%PDF');
    await fsp.writeFile(second, '%PDF');
    const baseline = {
      content: 'previous PDF',
      timestamp: 0,
      offset: undefined,
      limit: undefined,
    };
    ctx.readFileState.set(second, baseline);
    ctx.fileReadState.set(second, baseline);
    const restore = snapshotAttachmentDeltaState(ctx);
    vi.mocked(readPDF).mockResolvedValue({
      type: 'text',
      backend: 'wasm',
      originalSize: 4,
      pageCount: 1,
      firstPage: 1,
      lastPage: 1,
      lastCompletePage: 1,
      truncated: false,
      nextPage: null,
      content: 'new PDF text',
    });
    const attachments = await processAtMentionedFiles(
      '@first.pdf @second.pdf',
      ctx,
      undefined,
      undefined,
      'text',
    );
    restore([createAttachmentMessage(attachments[0])]);
    for (const cache of [ctx.readFileState, ctx.fileReadState]) {
      expect(cache.get(first)?.content).toBe('new PDF text');
      expect(cache.get(second)).toMatchObject(baseline);
    }
  });

  it('keeps modified PDF bytes out of text change detection', async () => {
    const filename = path.join(tempRootDir, 'changed.PDF');
    await fsp.writeFile(filename, '%PDF-1.4 raw binary content changed');
    const baseline = {
      content: 'extracted PDF text',
      timestamp: 0,
      offset: undefined,
      limit: undefined,
    };
    ctx.readFileState.set(filename, baseline);
    ctx.fileReadState.set(filename, baseline);
    expect(await getChangedFiles(ctx)).toEqual([]);
    expect(ctx.readFileState.get(filename)).toEqual(baseline);
    expect(ctx.fileReadState.get(filename)).toMatchObject(baseline);
  });

  it('cleans PDF pages before upload and forwards the model and cancellation signal', async () => {
    const filename = path.join(tempRootDir, 'image.pdf');
    const outputDir = path.join(tempRootDir, 'pdf-images');
    await fsp.writeFile(filename, '%PDF');
    await fsp.mkdir(outputDir);
    await fsp.writeFile(
      path.join(outputDir, 'page-1.jpg'),
      await createJpegBuffer(20, 20),
    );
    vi.mocked(readPDF).mockResolvedValueOnce({
      type: 'images',
      backend: 'wasm',
      originalSize: 4,
      pageCount: 1,
      firstPage: 1,
      lastPage: 1,
      outputDir,
    });
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const hook = vi.fn(
      (_input: unknown, signal?: AbortSignal) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), {
            once: true,
          });
          entered();
        }),
    );
    ctx.config = {
      getModelProviderManager: () => ({
        getModel: async () => testListedModel('custom-vision', { is_vl: true }),
      }),
      getHookSystem: () => ({ fireImagePrepareEvent: hook }),
    } as unknown as Config;
    const pending = generateFileAttachment(
      filename,
      'at-mention',
      ctx,
      undefined,
      { signal: controller.signal, effectiveModel: 'custom-vision' },
    ).catch((error: unknown) => error);
    await started;
    const outputExistsDuringUpload = fs.existsSync(outputDir);
    controller.abort(new Error('cancel upload'));
    expect(outputExistsDuringUpload).toBe(false);
    expect(await pending).toMatchObject({ message: 'cancel upload' });
    expect(hook).toHaveBeenCalledWith(
      expect.objectContaining({ modelKey: 'custom-vision' }),
      controller.signal,
    );
    await expect(fsp.access(outputDir)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});

// ── getChangedFiles ────────────────────────────────────────────────────────

describe('getChangedFiles()', () => {
  let ctx: AttachmentToolUseContext;

  beforeEach(() => {
    ctx = createCtx('/project');
  });

  it('returns [] when readFileState is empty', async () => {
    const results = await getChangedFiles(ctx);
    expect(results).toEqual([]);
  });

  it('skips files with offset (paginated reads)', async () => {
    ctx.readFileState.set('/project/file.ts', {
      content: 'old content',
      timestamp: 0, // very old timestamp — would normally trigger change
      offset: 10,
      limit: undefined,
    });
    const results = await getChangedFiles(ctx);
    expect(results).toEqual([]);
  });

  it('skips files with limit (paginated reads)', async () => {
    ctx.readFileState.set('/project/file.ts', {
      content: 'old content',
      timestamp: 0,
      offset: undefined,
      limit: 50,
    });
    const results = await getChangedFiles(ctx);
    expect(results).toEqual([]);
  });

  it('removes deleted files from cache', async () => {
    // File that doesn't exist on disk
    ctx.readFileState.set('/project/nonexistent.ts', {
      content: 'content',
      timestamp: 0,
      offset: undefined,
      limit: undefined,
    });
    await getChangedFiles(ctx);
    expect(ctx.readFileState.has('/project/nonexistent.ts')).toBe(false);
  });
});

describe('changed-file limits with real files', () => {
  let dir: string;
  let ctx: AttachmentToolUseContext;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'changed-file-limits-'));
    ctx = createCtx(dir);
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  async function growEmptyMention(name: string, content: string) {
    const filename = path.join(dir, name);
    await fsp.writeFile(filename, '');
    await processAtMentionedFiles(`@"${filename}"`, ctx);
    expect(ctx.readFileState.get(filename)?.content).toBe('');
    await fsp.writeFile(filename, content);
    // Avoid depending on filesystem timestamp granularity or wall-clock sleeps.
    await fsp.utimes(filename, new Date(), new Date(Date.now() + 10_000));
    return filename;
  }

  it('bounds empty-to-large Unicode changes and sends the truncation notice to the model', async () => {
    const content = '中文😀'.repeat(3000);
    const filename = await growEmptyMention('unicode.txt', content);
    const [attachment] = await getChangedFiles(ctx);
    expect(attachment.type).toBe('edited_text_file');
    if (attachment.type !== 'edited_text_file')
      throw new Error('expected text');
    expect(Buffer.byteLength(attachment.snippet)).toBeLessThanOrEqual(
      CHANGED_FILE_SNIPPET_MAX_BYTES,
    );
    expect(attachment.snippet).not.toContain('\uFFFD');
    expect(attachment.truncationReason).toBe('file');
    // Exercise transcript serialization and the actual provider normalization,
    // so retained full content cannot accidentally leak into the model input.
    const visible = JSON.stringify(
      normalizeAttachmentsForAPI(
        JSON.parse(JSON.stringify([createAttachmentMessage(attachment)])),
      ),
    );
    expect(visible).toContain('truncated');
    expect(visible).toContain('Use Read with offset and limit');
    expect(visible).not.toContain(content);
    expect(ctx.fileReadState.get(filename)?.contentNotInModelContext).toBe(
      true,
    );
    expect(await getChangedFiles(ctx)).toEqual([]);

    const restored = createCtx(dir);
    attachment.restoreAttachmentContext(restored);
    expect(restored.readFileState.get(filename)?.contentNotInModelContext).toBe(
      true,
    );
  });

  it.each([
    ['bytes', () => 'x'.repeat(MAX_OUTPUT_SIZE + 1)],
    ['tokens', () => 'x'.repeat(MAX_READ_TOKENS * 4 + 1)],
  ])(
    'rejects empty-file growth over the %s limit and retains the prior baseline',
    async (_, makeContent) => {
      const filename = await growEmptyMention('overflow.txt', makeContent());
      await expect(
        readTextFileWithLimits(filename, 'txt', { wholeFile: true }),
      ).rejects.toThrow(/exceeds maximum/);
      const [attachment] = await getChangedFiles(ctx);
      expect(attachment).toMatchObject({
        type: 'edited_text_file',
        snippet: '',
        truncationReason: 'read_limit',
      });
      expect(JSON.stringify(attachment.toUserMessages())).toContain(
        'exceeded the Read size or token limit',
      );
      expect(ctx.readFileState.get(filename)?.content).toBe('');
      expect(ctx.fileReadState.get(filename)?.contentNotInModelContext).toBe(
        true,
      );
      expect(await getChangedFiles(ctx)).toEqual([]);
      // A later, readable version must still be detected after an overflow.
      await fsp.writeFile(filename, 'small again');
      await fsp.utimes(filename, new Date(), new Date(Date.now() + 20_000));
      expect(await getChangedFiles(ctx)).toMatchObject([
        { snippet: 'small again' },
      ]);
    },
  );

  it('enforces a hard cumulative budget and resets it on the next detection pass', async () => {
    for (let i = 0; i < 4; i++)
      await growEmptyMention(`${i}.txt`, 'x'.repeat(20_000));
    const attachments = await getChangedFiles(ctx);
    const texts = attachments.filter((a) => a.type === 'edited_text_file');
    expect(texts).toHaveLength(4);
    expect(
      texts.reduce((sum, a) => sum + Buffer.byteLength(a.snippet), 0),
    ).toBeLessThanOrEqual(CHANGED_FILES_TOTAL_MAX_BYTES);
    expect(
      texts.some((a) => a.snippet === '' && a.truncationReason === 'budget'),
    ).toBe(true);
    expect(
      texts.some((a) =>
        JSON.stringify(a.toUserMessages()).includes(
          'total changed-file injection budget',
        ),
      ),
    ).toBe(true);
    const filename = await growEmptyMention('next.txt', 'next change');
    expect(await getChangedFiles(ctx)).toMatchObject([
      { filename, snippet: 'next change' },
    ]);
  });

  it('keeps ordinary changes complete and suppresses mtime-only touches', async () => {
    const filename = await growEmptyMention('small.txt', 'hello\nworld');
    expect(await getChangedFiles(ctx)).toMatchObject([
      { snippet: 'hello\nworld' },
    ]);
    await fsp.utimes(filename, new Date(), new Date(Date.now() + 20_000));
    expect(await getChangedFiles(ctx)).toEqual([]);
  });

  it('reads a complete diff baseline beyond the default Read page length', async () => {
    const content = 'line\n'.repeat(DEFAULT_MAX_LINES_TEXT_FILE + 10);
    await growEmptyMention('many-lines.txt', content);
    const [attachment] = await getChangedFiles(ctx);
    expect(attachment).toMatchObject({ content, truncationReason: 'file' });
  });
});
