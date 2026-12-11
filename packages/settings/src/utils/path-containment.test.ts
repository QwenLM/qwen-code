/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { isContainedRelative } from './path-containment.js';

describe('isContainedRelative', () => {
  it('accepts the root itself and any descendant', () => {
    expect(isContainedRelative('')).toBe(true);
    expect(isContainedRelative('child')).toBe(true);
    expect(isContainedRelative(path.join('a', 'b', 'c'))).toBe(true);
  });

  it('accepts a child whose name merely starts with ".."', () => {
    // The shape every bare startsWith('..') gate misread as an escape.
    expect(isContainedRelative('..config')).toBe(true);
    expect(isContainedRelative('..')).toBe(false);
    expect(isContainedRelative(path.join('..config', 'deep'))).toBe(true);
  });

  it('rejects a parent walk and an absolute (other-drive) result', () => {
    expect(isContainedRelative(path.join('..', 'sibling'))).toBe(false);
    expect(isContainedRelative(path.join('..', '..config'))).toBe(false);
    expect(isContainedRelative(path.join('..', '..', 'up'))).toBe(false);
    expect(isContainedRelative(path.resolve('elsewhere'))).toBe(false);
  });
});
