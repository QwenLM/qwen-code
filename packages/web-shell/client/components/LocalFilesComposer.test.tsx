/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  claimsLocalFilesTypedQuery,
  createLocalFileComposerTag,
  searchLocalFilesForAtMention,
  type LocalFilesBridgeApi,
} from './LocalFilesComposer';
import type { LocalDirectoryEntry } from '../local-files/local-directory';

function createApi(
  tree: Record<string, LocalDirectoryEntry[]>,
): LocalFilesBridgeApi {
  return {
    rootName: 'my-project',
    listDirectory: vi.fn(async (path: string) => {
      const entries = tree[path];
      if (!entries) throw new Error(`Not found: ${path}`);
      return { entries, truncated: false, limit: 500 };
    }),
    readFile: vi.fn(),
  };
}

describe('claimsLocalFilesTypedQuery', () => {
  it('claims partial and complete local-files prefixes but not workspace names', () => {
    expect(claimsLocalFilesTypedQuery('local-')).toBe(true);
    expect(claimsLocalFilesTypedQuery('local-f')).toBe(true);
    expect(claimsLocalFilesTypedQuery('local-files/')).toBe(true);
    expect(claimsLocalFilesTypedQuery('local-files/app')).toBe(true);
    expect(claimsLocalFilesTypedQuery('local/')).toBe(true);
    expect(claimsLocalFilesTypedQuery('local/app')).toBe(true);
    expect(claimsLocalFilesTypedQuery('local-notes')).toBe(false);
    expect(claimsLocalFilesTypedQuery('local-n')).toBe(false);
    expect(claimsLocalFilesTypedQuery('src/app')).toBe(false);
  });
});

describe('createLocalFileComposerTag', () => {
  it('builds a device-scoped tag and escapes whitespace in the serialized token', () => {
    const tag = createLocalFileComposerTag(
      'my-project',
      'docs/my notes.md',
      'On device',
    );
    expect(tag).toEqual({
      id: 'local-file:my-project:docs/my notes.md',
      kind: 'file',
      label: 'my-project/docs/my notes.md · On device',
      value: 'my-project/docs/my notes.md · On device',
      serialized: '@local-files/docs/my\\ notes.md',
      metadata: {
        fileKind: 'file',
        filePath: 'docs/my notes.md',
        localFile: {
          source: 'local-device',
          rootName: 'my-project',
          path: 'docs/my notes.md',
        },
      },
    });
  });

  it('uses the shared reference escaping for unsafe filename characters', () => {
    const tag = createLocalFileComposerTag(
      'my-project',
      'docs/a@b:c.md',
      'On device',
    );
    expect(tag.serialized).toBe('@local-files/docs/a\\@b\\:c.md');
  });

  it('strips bidi and control characters before serializing local references', () => {
    const tag = createLocalFileComposerTag(
      'my-project',
      'docs/a\u202Eb\nc d.md',
      'On device',
    );
    expect(tag.serialized).toBe('@local-files/docs/abc\\ d.md');
  });
});

describe('searchLocalFilesForAtMention', () => {
  const tree: Record<string, LocalDirectoryEntry[]> = {
    '': [
      { name: 'README.md', path: 'README.md', kind: 'file' },
      { name: 'src', path: 'src', kind: 'directory' },
      { name: 'node_modules', path: 'node_modules', kind: 'directory' },
      { name: '.git', path: '.git', kind: 'directory' },
    ],
    src: [
      { name: 'App.tsx', path: 'src/App.tsx', kind: 'file' },
      { name: 'sub', path: 'src/sub', kind: 'directory' },
    ],
    'src/sub': [{ name: 'index.ts', path: 'src/sub/index.ts', kind: 'file' }],
    node_modules: [
      { name: 'App.tsx', path: 'node_modules/App.tsx', kind: 'file' },
    ],
    '.git': [{ name: 'HEAD', path: '.git/HEAD', kind: 'file' }],
  };

  it('finds nested files across subdirectories while skipping node_modules and .git', async () => {
    const api = createApi(tree);
    const items = await searchLocalFilesForAtMention(
      api,
      'local/App',
      new AbortController().signal,
      'On device',
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.label).toBe('App.tsx');
    expect(items[0]?.description).toBe('my-project/src/App.tsx · On device');
    expect(items[0]?.insertText).toBe('@local-files/src/App.tsx ');
    expect(items[0]?.composerTag?.metadata).toEqual({
      fileKind: 'file',
      filePath: 'src/App.tsx',
      localFile: {
        source: 'local-device',
        rootName: 'my-project',
        path: 'src/App.tsx',
      },
    });
  });

  it('supports explicit directory prefixes and returns empty on missing directories', async () => {
    const api = createApi(tree);
    const inSrc = await searchLocalFilesForAtMention(
      api,
      'local-files/src/',
      new AbortController().signal,
      'On device',
    );
    expect(inSrc.map((item) => item.label)).toEqual(['App.tsx', 'index.ts']);

    const nestedSub = await searchLocalFilesForAtMention(
      api,
      'local/src/sub',
      new AbortController().signal,
      'On device',
    );
    expect(nestedSub.map((item) => item.composerTag?.serialized)).toEqual([
      '@local-files/src/sub/index.ts',
    ]);

    const missing = await searchLocalFilesForAtMention(
      api,
      'local/does-not-exist/foo',
      new AbortController().signal,
      'On device',
    );
    expect(missing).toEqual([]);
  });

  it('stops immediately when aborted', async () => {
    const api = createApi(tree);
    const controller = new AbortController();
    controller.abort();
    const items = await searchLocalFilesForAtMention(
      api,
      'local/',
      controller.signal,
      'On device',
    );
    expect(items).toEqual([]);
    expect(api.listDirectory).not.toHaveBeenCalled();
  });
});
