/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { bootstrapWatchFilter, isWithinRoot } from './path-comparison.js';

describe('isWithinRoot', () => {
  const root = path.resolve('work', 'project');

  it('counts the root itself and any descendant as within', () => {
    expect(isWithinRoot(root, root)).toBe(true);
    expect(isWithinRoot(path.join(root, 'packages', 'api'), root)).toBe(true);
  });

  it('accepts a child whose name merely starts with ".."', () => {
    // Delegates to the shared escape test; a bare startsWith('..') reading
    // would call this legal child an escape (#19588).
    expect(isWithinRoot(path.join(root, '..config'), root)).toBe(true);
    expect(isWithinRoot(path.join(root, '..config', 'deep'), root)).toBe(true);
  });

  it('rejects a parent walk and an absolute (other-drive) result', () => {
    expect(isWithinRoot(path.resolve('work', 'sibling'), root)).toBe(false);
    expect(isWithinRoot(path.resolve('work'), root)).toBe(false);
    expect(isWithinRoot(path.resolve('elsewhere'), root)).toBe(false);
  });
});

describe('bootstrapWatchFilter', () => {
  const root = path.resolve('/home/user/.qwen');
  const ignored = bootstrapWatchFilter(root, 'extensions');

  it('keeps the root however chokidar spells it', () => {
    expect(ignored(root)).toBe(false);
    expect(ignored(root.split(path.sep).join('/'))).toBe(false);
    expect(ignored(`${root}${path.sep}`)).toBe(false);
  });

  it('keeps only the awaited entry under the root', () => {
    expect(ignored(path.join(root, 'extensions'))).toBe(false);
    expect(ignored(path.join(root, 'settings.json'))).toBe(true);
    expect(ignored(path.join(root, 'other'))).toBe(true);
  });
});
