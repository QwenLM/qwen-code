/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteArtifactSnapshot,
  retainArtifactSnapshot,
  readArtifactSnapshot,
  releaseArtifactSnapshot,
  saveArtifactSnapshot,
} from './artifact-snapshots.js';
import { MAX_ARTIFACT_BYTES } from './html.js';

describe('saved Artifact versions', () => {
  let runtime: string;
  beforeEach(async () => {
    runtime = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-snapshot-'));
    vi.stubEnv('QWEN_RUNTIME_DIR', runtime);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(runtime, { recursive: true, force: true });
  });

  // Saves `html` as an owner-held version of a 'Page' Artifact under `runtime`.
  const save = (html: string, url = 'https://example.com/latest') =>
    saveArtifactSnapshot(html, 'Page', url, 'owner', runtime);
  const read = (snapshot: Parameters<typeof readArtifactSnapshot>[0]) =>
    readArtifactSnapshot(snapshot, runtime);

  it('saves distinct invocations, preserving exact UTF-8 bytes after later saves', async () => {
    const html = '<h1>第一版</h1><script>let count=0</script>';
    const first = await save(html);
    const repeated = await save(html);
    const second = await save('<h1>第二版</h1>');
    expect(
      new Set([first.managedId, repeated.managedId, second.managedId]).size,
    ).toBe(3);
    await expect(read(first)).resolves.toBe(html);
    await expect(read(second)).resolves.toBe('<h1>第二版</h1>');
    await expect(
      readArtifactSnapshot(first, path.join(runtime, 'other')),
    ).rejects.toThrow();
  });

  it('rejects missing, changed and oversized files without reading latest', async () => {
    const snapshot = await save('original');
    const file = fileURLToPath(snapshot.url!);
    await fs.writeFile(file, 'changed');
    await expect(read(snapshot)).rejects.toThrow();
    const handle = await fs.open(file, 'r+');
    await handle.truncate(MAX_ARTIFACT_BYTES + 1);
    await handle.close();
    await expect(read(snapshot)).rejects.toThrow();
    await fs.unlink(file);
    await expect(read(snapshot)).rejects.toThrow();
  });

  it('rejects forged descriptors and symlink files or directories even with matching bytes', async () => {
    const snapshot = await save('original');
    for (const override of [
      { source: 'client' },
      { toolName: 'record_artifact' },
      { source: 'tool', toolName: 'record_artifact' },
      { managedId: '../outside' },
      { metadata: { artifactType: 'web_preview_snapshot' } },
      { storage: 'external_url' as const },
      { url: 'file:///tmp/elsewhere.html' },
    ]) {
      await expect(read({ ...snapshot, ...override })).rejects.toThrow();
    }
    const file = fileURLToPath(snapshot.url!);
    const outside = path.join(runtime, 'outside.html');
    await fs.writeFile(outside, 'original');
    await fs.unlink(file);
    await fs.symlink(outside, file);
    await expect(read(snapshot)).rejects.toThrow();
    const dir = path.dirname(file);
    await fs.rm(dir, { recursive: true });
    const otherDir = path.join(runtime, 'other');
    await fs.mkdir(otherDir);
    await fs.writeFile(path.join(otherDir, 'index.html'), 'original');
    await fs.symlink(otherDir, dir, 'dir');
    await expect(read(snapshot)).rejects.toThrow();
  });

  it('reclaims an evicted snapshot while retained versions stay readable', async () => {
    const first = await save('<h1>v1</h1>');
    const second = await save('<h1>v2</h1>');
    await deleteArtifactSnapshot(first, runtime, 'owner');
    await expect(read(first)).rejects.toThrow();
    await expect(read(second)).resolves.toBe('<h1>v2</h1>');
    // Reclaiming an already-reclaimed snapshot is a quiet no-op.
    await expect(
      deleteArtifactSnapshot(first, runtime, 'owner'),
    ).resolves.toBeUndefined();
  });

  it('preserves unloaded fork ownership and removes bytes only for the final owner', async () => {
    const snapshot = await save('shared', 'https://example.com');
    await retainArtifactSnapshot(snapshot, runtime, 'fork', 'committed-fork');
    await retainArtifactSnapshot(snapshot, runtime, 'fork', 'failed-fork');
    await deleteArtifactSnapshot(snapshot, runtime, 'fork', 'failed-fork');
    await deleteArtifactSnapshot(snapshot, runtime, 'owner');
    await expect(read(snapshot)).resolves.toBe('shared');
    await deleteArtifactSnapshot(snapshot, runtime, 'fork');
    await expect(
      fs.stat(path.dirname(fileURLToPath(snapshot.url!))),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['references', 'index.html', 'snapshot directory'])(
    'resumes a recorded release after the last reference is removed (%s)',
    async (interruptedAt) => {
      const snapshot = await save('history');
      const file = await fs.realpath(fileURLToPath(snapshot.url!));
      const directory = path.dirname(file);
      const references = path.join(directory, 'references');
      let started = false;
      const release = (owner: string) =>
        releaseArtifactSnapshot(
          snapshot,
          runtime,
          owner,
          undefined,
          undefined,
          {
            started,
            markStarted: async () => {
              started = true;
            },
          },
        );
      await expect(release('unrelated-session')).resolves.toBe(false);
      expect(started).toBe(false);

      const unlink = fs.unlink.bind(fs);
      const rmdir = fs.rmdir.bind(fs);
      const unlinkSpy = vi
        .spyOn(fs, 'unlink')
        .mockImplementation(async (entry) => {
          if (interruptedAt === 'index.html' && entry === file)
            throw new Error('interrupted release');
          return unlink(entry);
        });
      const rmdirSpy = vi
        .spyOn(fs, 'rmdir')
        .mockImplementation(async (entry, options) => {
          if (
            (interruptedAt === 'references' && entry === references) ||
            (interruptedAt === 'snapshot directory' && entry === directory)
          ) {
            throw new Error('interrupted release');
          }
          return rmdir(entry, options);
        });
      try {
        await expect(release('owner')).rejects.toThrow('interrupted release');
        expect(started).toBe(true);
        if (interruptedAt === 'references') {
          await expect(fs.readdir(references)).resolves.toEqual([]);
        }
      } finally {
        unlinkSpy.mockRestore();
        rmdirSpy.mockRestore();
      }
      await expect(release('owner')).resolves.toBe(true);
      await expect(fs.stat(directory)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expect(release('owner')).resolves.toBe(true);
    },
  );

  it('keeps a new fork reference when resuming a recorded release', async () => {
    const snapshot = await save('shared');
    const markStarted = vi.fn(async () => {});
    const assertOwned = () => {
      // Losing the source lock after unlinking its reference must be retriable.
      if (markStarted.mock.calls.length && --remainingChecks === 0)
        throw new Error('lock lost');
    };
    let remainingChecks = 2;
    await expect(
      releaseArtifactSnapshot(
        snapshot,
        runtime,
        'owner',
        undefined,
        assertOwned,
        {
          started: false,
          markStarted,
        },
      ),
    ).rejects.toThrow('lock lost');
    await retainArtifactSnapshot(snapshot, runtime, 'fork', 'committed');
    await expect(
      releaseArtifactSnapshot(
        snapshot,
        runtime,
        'owner',
        undefined,
        undefined,
        {
          started: true,
          markStarted,
        },
      ),
    ).resolves.toBe(true);
    expect(markStarted).toHaveBeenCalledOnce();
    await expect(read(snapshot)).resolves.toBe('shared');
  });

  it('uses the captured runtime and never collects an untracked legacy snapshot', async () => {
    const snapshot = await save('history', 'https://example.com');
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(runtime, 'other'));
    await deleteArtifactSnapshot(
      snapshot,
      path.join(runtime, 'other'),
      'owner',
    );
    await expect(read(snapshot)).resolves.toBe('history');
    const legacy = { ...snapshot, metadata: { ...snapshot.metadata } };
    delete legacy.metadata['qwen.snapshot.references'];
    await deleteArtifactSnapshot(legacy, runtime, 'owner');
    await expect(read(snapshot)).resolves.toBe('history');
    await deleteArtifactSnapshot(snapshot, runtime, 'owner');
    await expect(read(snapshot)).rejects.toThrow();
  });

  it('fails a retain after reclamation claims the reference directory', async () => {
    const snapshot = await save('history', 'https://example.com');
    await fs.rm(
      path.join(path.dirname(fileURLToPath(snapshot.url!)), 'references'),
      { recursive: true },
    );
    await expect(
      retainArtifactSnapshot(snapshot, runtime, 'fork', 'operation'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.rm(path.dirname(fileURLToPath(snapshot.url!)), {
      recursive: true,
    });
    await expect(
      retainArtifactSnapshot(snapshot, runtime, 'fork', 'operation'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('cleans partial files when writing the snapshot fails', async () => {
    const write = fs.writeFile.bind(fs);
    const spy = vi
      .spyOn(fs, 'writeFile')
      .mockImplementation(async (...args) => {
        if (String(args[0]).endsWith('index.html'))
          throw new Error('disk full');
        return write(...args);
      });
    try {
      await expect(save('history', 'https://example.com')).rejects.toThrow(
        'disk full',
      );
    } finally {
      spy.mockRestore();
    }
    expect(
      await fs.readdir(path.join(runtime, 'artifacts', 'snapshots')),
    ).toEqual([]);
  });

  it('rechecks deletion ownership after asynchronous reference lookup', async () => {
    const snapshot = await save('history', 'https://example.com');
    let lost = false;
    const readdir = fs.readdir.bind(fs);
    const spy = vi.spyOn(fs, 'readdir').mockImplementation(async (...args) => {
      const result = await readdir(...args);
      lost = true;
      return result;
    });
    try {
      await expect(
        deleteArtifactSnapshot(snapshot, runtime, 'owner', undefined, () => {
          if (lost) throw new Error('lease lost');
        }),
      ).rejects.toThrow('lease lost');
    } finally {
      spy.mockRestore();
    }
    await expect(read(snapshot)).resolves.toBe('history');
  });

  it('never deletes outside the exact file the descriptor points at', async () => {
    const snapshot = await save('original');
    const id = snapshot.managedId!.slice('preview-'.length);
    for (const override of [
      // Classifier rejects: wrong suffix, wrong metadata, wrong source.
      { url: 'file:///tmp/elsewhere.html' },
      { managedId: '../outside' },
      { metadata: { artifactType: 'web_preview_snapshot' } },
      { source: 'client' as const },
      // Classifier passes, but the url root is another runtime's tree:
      // reclamation must not follow it anywhere.
      {
        url: pathToFileURL(
          path.join(
            runtime,
            'foreign',
            'artifacts',
            'snapshots',
            id,
            'index.html',
          ),
        ).href,
      },
    ]) {
      await deleteArtifactSnapshot(
        { ...snapshot, ...override },
        runtime,
        'owner',
      );
      await expect(read(snapshot)).resolves.toBe('original');
    }
  });
});
