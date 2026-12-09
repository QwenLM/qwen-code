/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as paths from '../utils/paths.js';
import { getLspDocumentPathsForMatching } from './lsp-path.js';

const workspaceRoot = path.resolve('workspace-view');
const backingRoot = path.resolve('workspace-files');
const documentPath = path.join(workspaceRoot, 'src', 'example.ts');
const documentUri = pathToFileURL(documentPath).toString();
const backingPath = path.join(backingRoot, 'src', 'reference.ts');
const backingUri = pathToFileURL(backingPath).toString();

afterEach(() => vi.restoreAllMocks());

describe('getLspDocumentPathsForMatching', () => {
  it.each([
    ['hover', { filePath: path.join('src', 'example.ts') }],
    ['incomingCalls', { callHierarchyItem: { uri: documentUri } }],
    ['outgoingCalls', { callHierarchyItem: { uri: documentUri } }],
  ])(
    'matches the document URI and backing file for %s',
    (operation, target) => {
      vi.spyOn(paths, 'pathHasRedirectorHop').mockReturnValue(false);
      const lookup = vi
        .spyOn(fs.realpathSync, 'native')
        .mockImplementation((file) => {
          if (file === workspaceRoot) return backingRoot;
          if (file === documentPath) return backingPath;
          throw new Error('Unexpected path lookup');
        });
      const input = { operation, ...target };
      const originalInput = structuredClone(input);

      expect(getLspDocumentPathsForMatching(input, workspaceRoot)).toEqual(
        expect.arrayContaining([
          documentUri,
          documentPath,
          'src/example.ts',
          backingUri,
          backingPath,
          'src/reference.ts',
        ]),
      );
      expect(input).toStrictEqual(originalInput);
      expect(lookup).toHaveBeenCalledWith(documentPath);
      expect(lookup).toHaveBeenCalledWith(workspaceRoot);
    },
  );

  it('matches an in-memory document URI without a filesystem lookup', () => {
    const lookup = vi
      .spyOn(fs.realpathSync, 'native')
      .mockReturnValue(backingPath);
    const uri = 'untitled://workspace/notes.ts';

    expect(
      getLspDocumentPathsForMatching(
        { operation: 'hover', filePath: uri },
        workspaceRoot,
      ),
    ).toEqual([uri]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('leaves the backing file unknown for a path reported as redirected', () => {
    vi.spyOn(paths, 'pathHasRedirectorHop').mockImplementation(
      (value) => value === documentPath,
    );
    const lookup = vi
      .spyOn(fs.realpathSync, 'native')
      .mockReturnValue(backingRoot);

    expect(
      getLspDocumentPathsForMatching(
        { operation: 'hover', filePath: documentUri },
        workspaceRoot,
      ),
    ).toBeUndefined();
    expect(lookup).not.toHaveBeenCalledWith(documentPath);
  });

  it('leaves the backing file unknown when the native lookup fails', () => {
    vi.spyOn(paths, 'pathHasRedirectorHop').mockReturnValue(false);
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(() => {
      throw new Error('File is unavailable');
    });

    expect(
      getLspDocumentPathsForMatching(
        { operation: 'hover', filePath: documentUri },
        workspaceRoot,
      ),
    ).toBeUndefined();
  });
});
