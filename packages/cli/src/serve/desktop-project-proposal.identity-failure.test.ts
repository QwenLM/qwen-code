/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import type { PathLike, StatSyncOptions } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Poses a volume that cannot report the identity of a folder it just created:
// `lstatSync` throws for the armed target once that target exists, while every
// other call delegates to the real filesystem.
const identityLookup = vi.hoisted(() => ({ target: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const lstatSync = ((path: PathLike, options?: StatSyncOptions) => {
    if (String(path) === identityLookup.target && actual.existsSync(path)) {
      throw Object.assign(new Error('EACCES: permission denied'), {
        code: 'EACCES',
      });
    }
    return options === undefined
      ? actual.lstatSync(path)
      : actual.lstatSync(path, options);
  }) as typeof actual.lstatSync;
  return { ...actual, lstatSync, default: { ...actual, lstatSync } };
});

const { previewDesktopProject } = await import('./desktop-project-proposal.js');

describe('Desktop project preview identity failure', () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'desktop-project-')));
    identityLookup.target = '';
  });

  afterEach(() => {
    identityLookup.target = '';
    rmSync(root, { recursive: true, force: true });
  });

  it('preserves and reports a created folder whose identity could not be read', () => {
    const path = join(root, 'unidentifiable');
    identityLookup.target = path;
    const proposal = previewDesktopProject({ operation: 'create', path });

    expect(() => proposal.prepare()).toThrow();
    expect(existsSync(path)).toBe(true);
    // The folder exists but cannot be verified as ours, so cleanup must not
    // claim it was never created — the route reports the residual path.
    expect(proposal.cleanupCreatedDirectory()).toBe('remains');
    expect(existsSync(path)).toBe(true);
  });

  it('still reports not_created when preparation fails before creating', () => {
    const path = join(root, 'never-created');
    identityLookup.target = path;
    const proposal = previewDesktopProject({ operation: 'create', path });

    mkdirSync(join(root, 'never-created'));
    expect(() => proposal.prepare()).toThrow();
    expect(proposal.cleanupCreatedDirectory()).toBe('not_created');
  });
});
