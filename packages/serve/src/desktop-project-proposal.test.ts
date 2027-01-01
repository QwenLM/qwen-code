/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { previewDesktopProject } from './desktop-project-proposal.js';

describe('Desktop project preview', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'desktop-project-')));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('shows the exact path and does not create an empty project until preparation', () => {
    const path = join(root, 'New project');
    const proposal = previewDesktopProject({ kind: 'empty', path });
    expect(proposal.request).toEqual({ kind: 'empty', path });
    expect(existsSync(path)).toBe(false);
    proposal.prepare();
    proposal.assertUnchanged();
    expect(readdirSync(path)).toEqual([]);
  });

  it('does not overwrite a folder that appears after preview', () => {
    const path = join(root, 'new');
    const proposal = previewDesktopProject({ kind: 'empty', path });
    mkdirSync(path);
    writeFileSync(join(path, 'keep'), 'existing data');
    expect(() => proposal.prepare()).toThrow();
    expect(readdirSync(path)).toEqual(['keep']);
  });

  it('does not create inside a replacement parent', () => {
    const parent = join(root, 'parent');
    mkdirSync(parent);
    const path = join(parent, 'new');
    const proposal = previewDesktopProject({ kind: 'empty', path });
    renameSync(parent, join(root, 'old-parent'));
    mkdirSync(parent);
    expect(() => proposal.prepare()).toThrow('folder changed');
    expect(existsSync(path)).toBe(false);
  });

  it('rejects registration if an existing folder changes after approval', () => {
    const path = join(root, 'existing');
    mkdirSync(path);
    const proposal = previewDesktopProject({ kind: 'existing', path });
    expect(proposal.request).toEqual({ kind: 'existing', path });
    proposal.prepare();
    renameSync(path, join(root, 'previous'));
    mkdirSync(path);
    expect(() => proposal.assertUnchanged()).toThrow('folder changed');
  });

  it('removes an empty newly created directory on cleanup so create can be retried', () => {
    const path = join(root, 'retryable');
    const proposal = previewDesktopProject({ kind: 'empty', path });
    proposal.prepare();
    expect(existsSync(path)).toBe(true);
    expect(proposal.cleanupCreatedDirectory()).toBe('removed');
    expect(existsSync(path)).toBe(false);
    expect(() => previewDesktopProject({ kind: 'empty', path })).not.toThrow();
  });

  it('keeps user files and reports remains when a newly created directory is non-empty', () => {
    const path = join(root, 'non-empty');
    const proposal = previewDesktopProject({ kind: 'empty', path });
    proposal.prepare();
    writeFileSync(join(path, 'note.txt'), 'keep');
    expect(proposal.cleanupCreatedDirectory()).toBe('remains');
    expect(readdirSync(path)).toEqual(['note.txt']);
  });

  it('never removes an existing directory during add cleanup', () => {
    const path = join(root, 'existing-add');
    mkdirSync(path);
    const proposal = previewDesktopProject({ kind: 'existing', path });
    proposal.prepare();
    expect(proposal.cleanupCreatedDirectory()).toBe('not_created');
    expect(existsSync(path)).toBe(true);
  });

  it('registers an existing folder requested with a trailing separator', () => {
    const path = join(root, 'Reading List');
    mkdirSync(path);
    const proposal = previewDesktopProject({
      kind: 'existing',
      path: `${path}${sep}`,
    });
    expect(proposal.request).toEqual({ kind: 'existing', path });
    proposal.prepare();
    proposal.assertUnchanged();
  });

  it('creates a folder requested with a trailing separator', () => {
    const path = join(root, 'New project');
    const proposal = previewDesktopProject({
      kind: 'empty',
      path: `${path}${sep}`,
    });
    expect(proposal.request).toEqual({ kind: 'empty', path });
    proposal.prepare();
    expect(readdirSync(path)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'registers a folder whose name ends in a backslash, not its sibling',
    () => {
      const escaped = join(root, 'Reading List\\');
      mkdirSync(escaped);
      mkdirSync(join(root, 'Reading List'));
      const proposal = previewDesktopProject({
        kind: 'existing',
        path: escaped,
      });
      expect(proposal.request).toEqual({ kind: 'existing', path: escaped });
      proposal.prepare();
      proposal.assertUnchanged();
    },
  );

  it('still rejects a separator-only or traversal path', () => {
    expect(() =>
      previewDesktopProject({ kind: 'existing', path: sep }),
    ).toThrow();
    expect(() => previewDesktopProject({ kind: 'empty', path: sep })).toThrow();
    expect(() =>
      previewDesktopProject({
        kind: 'existing',
        path: `${root}${sep}..${sep}`,
      }),
    ).toThrow();
  });
  it('validates and preserves an optional sidebar display name', () => {
    const target = join(root, 'Named Project');
    const proposal = previewDesktopProject({
      kind: 'empty',
      path: target,
      name: '  Reading List  ',
    });
    expect(proposal.request).toEqual({
      kind: 'empty',
      path: target,
      name: 'Reading List',
    });
    expect(() =>
      previewDesktopProject({
        kind: 'empty',
        path: target,
        name: '   ',
      }),
    ).toThrow();
  });
});
