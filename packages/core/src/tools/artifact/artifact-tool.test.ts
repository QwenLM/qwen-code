/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../../config/config.js';
import { StandardFileSystemService } from '../../services/fileSystemService.js';
import { ToolErrorType } from '../tool-error.js';
import { ArtifactTool, type UrlOpener } from './artifact-tool.js';
import { LocalPublisher } from './local-publisher.js';
import { MAX_ARTIFACT_BYTES } from './html.js';
import { readArtifactSnapshot } from './artifact-snapshots.js';
import type { ArtifactPublisher, ArtifactPublisherKind } from './publisher.js';

const signal = new AbortController().signal;

const stubPublisher = (kind: ArtifactPublisherKind): ArtifactPublisher => ({
  kind,
  publish: async () => ({ id: 'x', url: 'https://h/x' }),
});

const failingPublisher = (err: unknown): ArtifactPublisher => ({
  kind: 'oss',
  publish: async () => {
    throw err;
  },
});

describe('ArtifactTool', () => {
  let workdir: string;
  let outDir: string;
  let openSpy: ReturnType<typeof vi.fn>;
  let tool: ArtifactTool;

  const makeConfig = (): Config =>
    ({
      getFileSystemService: () => new StandardFileSystemService(),
      getTargetDir: () => workdir,
      isArtifactSnapshotsEnabled: () => true,
      isRecordArtifactEnabled: () => true,
      getSessionId: () => 'artifact-session',
      storage: {
        getRuntimeBaseDir: () => path.join(outDir, 'runtime'),
      },
      shouldAutoOpenArtifact: () =>
        process.env['QWEN_ARTIFACT_NO_AUTO_OPEN'] !== '1',
    }) as unknown as Config;

  const makeTool = (
    overrides: Record<string, unknown> = {},
    publisher: ArtifactPublisher = new LocalPublisher(outDir),
  ) =>
    new ArtifactTool(
      { ...makeConfig(), ...overrides } as unknown as Config,
      publisher,
      openSpy as unknown as UrlOpener,
    );

  const writeFragment = async (name: string, content: string) => {
    const p = path.join(workdir, name);
    await fs.writeFile(p, content, 'utf8');
    return p;
  };

  const run = (file: string, t = tool, sig = signal) =>
    t.build({ file_path: file }).execute(sig);

  const publish = async (name: string, content: string, t = tool) =>
    run(await writeFragment(name, content), t);

  beforeEach(async () => {
    workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-art-src-'));
    outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-art-out-'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(outDir, 'runtime'));
    openSpy = vi.fn(async () => {});
    tool = makeTool();
  });

  afterEach(async () => {
    await fs.rm(workdir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
    delete process.env['QWEN_ARTIFACT_NO_AUTO_OPEN'];
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('describes browser opening as settings-dependent', () => {
    expect(tool.description).toContain('depending on settings');
    expect(tool.description).not.toContain('and opens it in the browser');
  });

  it('prefers itself over record_artifact for published HTML', () => {
    expect(tool.description).toContain(
      'Use this, not record_artifact, for HTML.',
    );
  });

  it('publishes a fragment, wraps it, and opens the url', async () => {
    const file = await writeFragment('page.html', '<h1>Report</h1>');
    const res = await tool
      .build({ file_path: file, title: 'My Report' })
      .execute(signal);

    expect(res.error).toBeUndefined();
    expect(res.llmContent).toMatch(/Published artifact/);
    expect(res.llmContent).toMatch(/file:\/\//);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(res.artifacts).toMatchObject([
      {
        kind: 'html',
        storage: 'published',
        title: 'My Report',
        mimeType: 'text/html',
      },
      {
        kind: 'html',
        storage: 'published',
        title: 'My Report',
        metadata: { artifactType: 'web_preview_snapshot' },
      },
    ]);
    expect(res.artifacts?.[0]?.url).toMatch(/^file:\/\//);
    expect(res.artifacts?.[0]?.managedId).toBeTruthy();
    expect(res.artifacts?.[0]?.metadata?.['qwen.published.sha256']).toMatch(
      /^[0-9a-f]{64}$/,
    );

    expect(res.artifacts?.[1]?.metadata?.['publishedUrl']).toBe(
      res.artifacts?.[0]?.url,
    );
    const published = res.resultFilePaths?.[0];
    expect(published).toBeTruthy();
    const html = await fs.readFile(published!, 'utf8');
    expect(html).toMatch(/^<!doctype html>/i);
    expect(html).toContain('<title>My Report</title>');
    expect(html).toContain('<h1>Report</h1>');
  });

  it('redeploys the same source path to the same url', async () => {
    const file = await writeFragment('dash.html', '<p>v1</p>');
    const first = await run(file);

    await fs.writeFile(file, '<p>v2</p>', 'utf8');
    const second = await run(file);

    // Same source path → same published file (redeploy in place).
    expect(second.resultFilePaths?.[0]).toBe(first.resultFilePaths?.[0]);

    const html = await fs.readFile(second.resultFilePaths![0], 'utf8');
    expect(html).toContain('<p>v2</p>');
    expect(html).not.toContain('<p>v1</p>');
    expect(second.artifacts?.[0]?.metadata?.['qwen.published.sha256']).not.toBe(
      first.artifacts?.[0]?.metadata?.['qwen.published.sha256'],
    );
    const firstSnapshot = first.artifacts![1]!;
    const secondSnapshot = second.artifacts![1]!;
    expect(firstSnapshot.managedId).not.toBe(secondSnapshot.managedId);
    await fs.unlink(file);
    await fs.unlink(second.resultFilePaths![0]);
    const runtime = path.join(outDir, 'runtime');
    await expect(
      readArtifactSnapshot(firstSnapshot, runtime),
    ).resolves.toContain('<p>v1</p>');
    await expect(
      readArtifactSnapshot(secondSnapshot, runtime),
    ).resolves.toContain('<p>v2</p>');
  });

  it('does not accumulate historical files without a managed artifact store', async () => {
    tool = makeTool({ isArtifactSnapshotsEnabled: () => false });
    const file = await writeFragment('page.html', '<h1>Report</h1>');
    const urls = new Set<string | undefined>();
    for (let i = 0; i < 5; i++) {
      const result = await run(file);
      expect(result.error).toBeUndefined();
      expect(result.artifacts).toHaveLength(1);
      expect(result.llmContent).not.toContain('saved');
      urls.add(result.artifacts![0]!.url);
    }
    expect(urls.size).toBe(1);
    await expect(
      fs.stat(path.join(outDir, 'runtime', 'artifacts', 'snapshots')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['after publication', 'during snapshot write'])(
    'reclaims only the new snapshot when cancelled %s',
    async (abortPoint) => {
      const earlier = await publish('earlier.html', '<p>Earlier</p>');
      const priorSnapshot = earlier.artifacts![1]!;
      const runtime = path.join(outDir, 'runtime');
      const root = path.join(runtime, 'artifacts', 'snapshots');
      const beforeDirectories = await fs.readdir(root);
      const beforeHtml = await readArtifactSnapshot(priorSnapshot, runtime);
      const file = await writeFragment('cancel.html', '<p>Published</p>');
      const controller = new AbortController();
      if (abortPoint === 'after publication') {
        openSpy.mockImplementationOnce(async () => controller.abort());
      } else {
        const writeFile = fs.writeFile;
        vi.spyOn(fs, 'writeFile').mockImplementation(
          async (file, data, options) => {
            await writeFile(file, data, options);
            if (
              String(file).startsWith(root + path.sep) &&
              path.basename(String(file)) === 'index.html'
            ) {
              controller.abort();
            }
          },
        );
      }

      const result = await run(file, tool, controller.signal);

      expect(controller.signal.aborted).toBe(true);
      expect(result.artifacts).toBeUndefined();
      expect(result.error).toBeUndefined();
      expect(result.llmContent).toContain('Published artifact');
      expect(result.llmContent).not.toContain(
        'Artifact publishing was cancelled',
      );
      expect(await fs.readFile(result.resultFilePaths![0], 'utf8')).toContain(
        '<p>Published</p>',
      );
      expect(await fs.readdir(root)).toEqual(beforeDirectories);
      await expect(readArtifactSnapshot(priorSnapshot, runtime)).resolves.toBe(
        beforeHtml,
      );
    },
  );

  it('reports a saved-version failure even when latest publication succeeded', async () => {
    const file = await writeFragment('page.html', '<p>Published</p>');
    await fs.writeFile(path.join(outDir, 'runtime'), 'not a directory');
    const result = await run(file);
    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain(
      'historical version could not be saved',
    );
    expect(result.artifacts).toHaveLength(1);
    expect(await fs.readFile(result.resultFilePaths![0], 'utf8')).toContain(
      '<p>Published</p>',
    );
    expect(result.llmContent).toContain('Published artifact');
  });

  it('rejects a fragment with external references and does not publish', async () => {
    const res = await publish(
      'bad.html',
      '<script src="https://cdn.example.com/x.js"></script>',
    );

    expect(res.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(res.llmContent).toMatch(/self-contained/i);
    expect(openSpy).not.toHaveBeenCalled();
    await expect(fs.readdir(outDir)).resolves.toEqual([]);
  });

  it('distinguishes download-only HTML and temporary publish files in tool guidance', () => {
    expect(tool.description).toContain('download-only HTML');
    expect(tool.description).toContain('record_as_artifact: false');
    expect(tool.description).toContain('full HTML document');
  });

  it('publishes a self-contained full HTML document with CSP and preserves its layout', async () => {
    const fullDoc =
      '<!DOCTYPE html><html><head><title>Report</title><style>body{background:#111}</style></head><body><h1>Report</h1><p>Units sold: 123</p></body></html>';
    const res = await publish('report.html', fullDoc);

    expect(res.error).toBeUndefined();
    expect(res.artifacts).toMatchObject([
      {
        kind: 'html',
        storage: 'published',
        title: 'report',
        mimeType: 'text/html',
      },
      {
        kind: 'html',
        storage: 'published',
        title: 'report',
        metadata: { artifactType: 'web_preview_snapshot' },
      },
    ]);
    const published = res.resultFilePaths?.[0];
    expect(published).toBeTruthy();
    const html = await fs.readFile(published!, 'utf8');
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain('<title>Report</title>');
    expect(html).toContain('<style>body{background:#111}</style>');
    expect(html).not.toContain('box-sizing:border-box');
    expect(html).toContain('<h1>Report</h1><p>Units sold: 123</p>');

    const snapshotHtml = await readArtifactSnapshot(
      res.artifacts![1]!,
      path.join(outDir, 'runtime'),
    );
    expect(snapshotHtml).toBe(html);
  });

  it('rejects a full HTML document with external references and does not publish', async () => {
    const res = await publish(
      'full-external.html',
      '<!doctype html><html><head><base href="https://evil.example/"></head><body><p>x</p></body></html>',
    );
    expect(res.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(res.llmContent).toMatch(/self-contained/i);
    expect(openSpy).not.toHaveBeenCalled();
    await expect(fs.readdir(outDir)).resolves.toEqual([]);
  });

  it('enforces the published artifact size cap on full HTML documents', async () => {
    const overhead = '<!doctype html><html><head></head><body></body></html>'
      .length;
    const almostTooBig =
      '<!doctype html><html><head></head><body>' +
      'a'.repeat(MAX_ARTIFACT_BYTES - overhead - 1) +
      '</body></html>';
    const res = await publish('full-big.html', almostTooBig);
    expect(res.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
    expect(res.error?.message).toContain('Artifact is too large');
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('returns FILE_NOT_FOUND for a missing source file', async () => {
    const res = await run(path.join(workdir, 'nope.html'));
    expect(res.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
  });

  it('forwards cancellation signals to source file reads', async () => {
    const file = path.join(workdir, 'page.html');
    const controller = new AbortController();
    const readTextFile = vi.fn(async () => ({ content: '<p>x</p>' }));
    const signalAwareTool = makeTool(
      { getFileSystemService: () => ({ readTextFile }) },
      stubPublisher('oss'),
    );

    await run(file, signalAwareTool, controller.signal);

    expect(readTextFile).toHaveBeenCalledWith({
      path: file,
      maxOutputBytes: MAX_ARTIFACT_BYTES,
      signal: controller.signal,
    });
  });

  it('returns EXECUTION_FAILED when the publisher throws', async () => {
    const failingTool = makeTool(
      {},
      failingPublisher(new Error('network timeout')),
    );
    const res = await publish('page.html', '<p>x</p>', failingTool);

    expect(res.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(res.llmContent).toContain('network timeout');
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('rejects source fragments that exceed the artifact byte budget', async () => {
    const big = '<p>' + 'a'.repeat(MAX_ARTIFACT_BYTES) + '</p>';
    const res = await publish('big.html', big);
    expect(res.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
    expect(res.error?.message).toContain('source exceeds');
    expect(res.error?.message).toContain(`${MAX_ARTIFACT_BYTES} byte limit`);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('enforces the published artifact size cap', async () => {
    const almostTooBig = 'a'.repeat(MAX_ARTIFACT_BYTES - 1);
    const res = await publish('wrapped-big.html', almostTooBig);
    expect(res.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
    expect(res.error?.message).toContain('Artifact is too large');
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('skips auto-open when QWEN_ARTIFACT_NO_AUTO_OPEN=1', async () => {
    process.env['QWEN_ARTIFACT_NO_AUTO_OPEN'] = '1';
    const res = await publish('p.html', '<p>x</p>');
    expect(res.error).toBeUndefined();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('skips auto-open when disabled by settings', async () => {
    const noAutoOpenTool = makeTool({ shouldAutoOpenArtifact: () => false });
    const res = await publish('p.html', '<p>x</p>', noAutoOpenTool);

    expect(res.error).toBeUndefined();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('omits browser launch from confirmation when auto-open is disabled', async () => {
    const file = await writeFragment('p.html', '<p>x</p>');
    const details = await makeTool({ shouldAutoOpenArtifact: () => false })
      .build({ file_path: file })
      .getConfirmationDetails(signal);

    expect(details.type).toBe('info');
    if (details.type !== 'info') {
      throw new Error(`Unexpected confirmation type: ${details.type}`);
    }
    expect(details.prompt).toBe('Publish p.html as an interactive Artifact.');
  });

  it('reuses the confirmation auto-open decision during execution', async () => {
    const shouldAutoOpenArtifact = vi
      .fn()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const consistentTool = makeTool({ shouldAutoOpenArtifact });
    const file = await writeFragment('p.html', '<p>x</p>');
    const invocation = consistentTool.build({ file_path: file });

    const details = await invocation.getConfirmationDetails(signal);
    const res = await invocation.execute(signal);

    expect(details.type).toBe('info');
    if (details.type !== 'info') {
      throw new Error(`Unexpected confirmation type: ${details.type}`);
    }
    expect(details.prompt).toContain('and open it in your browser');
    expect(res.error).toBeUndefined();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(shouldAutoOpenArtifact).toHaveBeenCalledTimes(1);
  });

  it('rejects a relative file_path at build time', () => {
    expect(() => tool.build({ file_path: 'relative.html' })).toThrow(
      /absolute/i,
    );
  });

  it('derives a title from the filename when none is given', async () => {
    const res = await publish('release-notes.html', '<p>x</p>');
    const html = await fs.readFile(res.resultFilePaths![0], 'utf8');
    expect(html).toContain('<title>release-notes</title>');
  });

  it('tells the user a remote backend uploads, but a local one does not', async () => {
    const file = path.join(workdir, 'p.html');
    const promptOf = async (t: ArtifactTool) =>
      (
        (await t.build({ file_path: file }).getConfirmationDetails(signal)) as {
          prompt: string;
        }
      ).prompt;
    expect(await promptOf(makeTool({}, stubPublisher('oss')))).toMatch(
      /remote host \(oss\)/i,
    );
    expect(await promptOf(makeTool({}, stubPublisher('host')))).toMatch(
      /remote host \(custom upload\)/i,
    );
    expect(await promptOf(tool)).not.toMatch(/remote/i);
  });

  it.each<[string, unknown, boolean]>([
    [
      'reports a cancellation when the publisher aborts',
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      false,
    ],
    [
      'reports a cancellation for a Node abort error',
      Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }),
      false,
    ],
    [
      'reports a cancellation when the signal is aborted',
      new Error('network failure'),
      true,
    ],
  ])('%s', async (_title, err, preAborted) => {
    const controller = new AbortController();
    if (preAborted) controller.abort();
    const file = await writeFragment('page.html', '<p>x</p>');
    const res = await run(
      file,
      makeTool({}, failingPublisher(err)),
      controller.signal,
    );
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toMatch(/cancelled/i);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('stamps explicit workspace source path and byte SHA-256 on saved snapshots', async () => {
    const htmlDoc =
      '<!DOCTYPE html><html><head><title>Q4 Report</title></head><body><h1>Q4</h1></body></html>';
    const bomBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(htmlDoc, 'utf8'),
    ]);
    const reportPath = path.join(workdir, 'reports', 'q4.html');
    await fs.mkdir(path.dirname(reportPath), { recursive: true });
    await fs.writeFile(reportPath, bomBytes);

    const res = await run(reportPath);

    expect(res.error).toBeUndefined();
    const snapshot = res.artifacts?.find(
      (a) => a.metadata?.['artifactType'] === 'web_preview_snapshot',
    );
    expect(snapshot?.metadata).toMatchObject({
      artifactType: 'web_preview_snapshot',
      'qwen.published.sourceWorkspacePath': 'reports/q4.html',
      'qwen.published.sourceSha256': createHash('sha256')
        .update(bomBytes)
        .digest('hex'),
    });
  });

  it('only passes local HTML source identity when recording is enabled', async () => {
    const file = await writeFragment('report.html', '<p>report</p>');
    for (const result of [
      await run(file, makeTool({}, stubPublisher('host'))),
      await run(file, makeTool({ isRecordArtifactEnabled: () => false })),
      await publish('notes.md', '<p>notes</p>'),
    ]) {
      expect(result.artifacts?.[1]?.metadata?.['artifactType']).toBe(
        'web_preview_snapshot',
      );
      expect(result.artifacts?.[1]?.metadata).not.toHaveProperty(
        'qwen.published.sourceWorkspacePath',
      );
    }
  });

  it('omits source link metadata for files outside the workspace or under .qwen/tmp', async () => {
    const outsideDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-artifact-outside-'),
    );
    try {
      const outsidePath = path.join(outsideDir, 'external.html');
      await fs.writeFile(outsidePath, '<p>outside</p>', 'utf8');
      const tmpPath = path.join(workdir, '.qwen', 'tmp', 'draft.html');
      await fs.mkdir(path.dirname(tmpPath), { recursive: true });
      await fs.writeFile(tmpPath, '<p>draft</p>', 'utf8');

      for (const filePath of [outsidePath, tmpPath]) {
        const res = await run(filePath);
        expect(res.error).toBeUndefined();
        const snapshot = res.artifacts?.find(
          (a) => a.metadata?.['artifactType'] === 'web_preview_snapshot',
        );
        expect(snapshot?.metadata).toBeDefined();
        expect(snapshot?.metadata).not.toHaveProperty(
          'qwen.published.sourceWorkspacePath',
        );
        expect(snapshot?.metadata).not.toHaveProperty(
          'qwen.published.sourceSha256',
        );
      }
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});
