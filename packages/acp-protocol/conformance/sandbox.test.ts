/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { directoryIdentityFromStat } from './sandbox.js';

it.each([
  [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  [0, 0],
  [Number.MAX_SAFE_INTEGER + 1, 0],
])('encodes directory inode %i as %i', (ino, inode) => {
  const canonicalPath = '/workspace/conversations';
  expect(directoryIdentityFromStat(canonicalPath, { dev: 42, ino })).toEqual({
    canonicalPath,
    device: 42,
    inode,
  });
});
