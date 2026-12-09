/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { safeRealpath, verifyNoSymlinkAncestors } from './fs-safety.js';

describe('fs-safety', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-fs-safety-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-fs-safety-out-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  describe('safeRealpath', () => {
    it('resolves a symlink to its target and returns undefined for a missing path', async () => {
      const target = path.join(outside, 'target');
      fs.mkdirSync(target);
      const link = path.join(root, 'link');
      fs.symlinkSync(target, link);

      await expect(safeRealpath(link)).resolves.toBe(fs.realpathSync(target));
      await expect(
        safeRealpath(path.join(root, 'does-not-exist')),
      ).resolves.toBeUndefined();
    });
  });

  describe('verifyNoSymlinkAncestors', () => {
    it('accepts a real nested directory and a legitimate ..-prefixed child name', async () => {
      const nested = path.join(root, 'a', 'b');
      fs.mkdirSync(nested, { recursive: true });
      const dotDotNamed = path.join(root, '..legit-child', 'chats');
      fs.mkdirSync(dotDotNamed, { recursive: true });
      const realRoot = fs.realpathSync(root);

      await expect(
        verifyNoSymlinkAncestors(root, realRoot, nested),
      ).resolves.toBe('ok');
      await expect(
        verifyNoSymlinkAncestors(root, realRoot, dotDotNamed),
      ).resolves.toBe('ok');
      // Containment check is skipped when the caller has no resolved root.
      await expect(
        verifyNoSymlinkAncestors(root, undefined, nested),
      ).resolves.toBe('ok');
    });

    it('rejects the root itself, parent escapes, and absolute paths outside the root', async () => {
      const realRoot = fs.realpathSync(root);
      await expect(
        verifyNoSymlinkAncestors(root, realRoot, root),
      ).resolves.toBe('unsafe');
      await expect(
        verifyNoSymlinkAncestors(root, realRoot, path.join(root, '..')),
      ).resolves.toBe('unsafe');
      await expect(
        verifyNoSymlinkAncestors(
          root,
          realRoot,
          path.join(root, '..', 'sibling'),
        ),
      ).resolves.toBe('unsafe');
      await expect(
        verifyNoSymlinkAncestors(root, realRoot, outside),
      ).resolves.toBe('unsafe');
    });

    it('rejects a symlink at the leaf or at any intermediate component', async () => {
      const externalTree = path.join(outside, 'tree');
      fs.mkdirSync(path.join(externalTree, 'archive'), { recursive: true });
      const realRoot = fs.realpathSync(root);

      const leafLinkParent = path.join(root, 'leaf-parent');
      fs.mkdirSync(leafLinkParent);
      fs.symlinkSync(externalTree, path.join(leafLinkParent, 'chats'));
      await expect(
        verifyNoSymlinkAncestors(
          root,
          realRoot,
          path.join(leafLinkParent, 'chats'),
        ),
      ).resolves.toBe('unsafe');

      // Intermediate component swapped for a symlink: the leaf still resolves
      // to a real directory through the link, so only the per-component lstat
      // walk can reject it.
      fs.symlinkSync(externalTree, path.join(root, 'swapped'));
      await expect(
        verifyNoSymlinkAncestors(
          root,
          realRoot,
          path.join(root, 'swapped', 'archive'),
        ),
      ).resolves.toBe('unsafe');
      expect(fs.existsSync(path.join(externalTree, 'archive'))).toBe(true);
    });

    it('rejects a non-directory component and reports missing for ENOENT', async () => {
      const realRoot = fs.realpathSync(root);
      const fileComponent = path.join(root, 'not-a-dir');
      fs.writeFileSync(fileComponent, 'x');
      await expect(
        verifyNoSymlinkAncestors(
          root,
          realRoot,
          path.join(fileComponent, 'child'),
        ),
      ).resolves.toBe('unsafe');

      await expect(
        verifyNoSymlinkAncestors(root, realRoot, path.join(root, 'gone')),
      ).resolves.toBe('missing');
      await expect(
        verifyNoSymlinkAncestors(
          root,
          realRoot,
          path.join(root, 'gone', 'deeper'),
        ),
      ).resolves.toBe('missing');
    });

    it('reports error for a non-ENOENT lstat failure on an intermediate component', async () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      const locked = path.join(root, 'locked');
      fs.mkdirSync(path.join(locked, 'child'), { recursive: true });
      const realRoot = fs.realpathSync(root);
      fs.chmodSync(locked, 0o000);
      try {
        await expect(
          verifyNoSymlinkAncestors(root, realRoot, path.join(locked, 'child')),
        ).resolves.toBe('error');
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    });

    it('rejects a parent whose resolved path escapes the resolved managed root', async () => {
      const nested = path.join(root, 'a', 'b');
      fs.mkdirSync(nested, { recursive: true });
      // Deliberately pass an unrelated resolved root so only the realpath
      // parent-containment clause can reject this otherwise-real path.
      await expect(
        verifyNoSymlinkAncestors(root, fs.realpathSync(outside), nested),
      ).resolves.toBe('unsafe');
    });
  });
});
