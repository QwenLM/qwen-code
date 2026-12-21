/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { assertManagedSessionStableId } from './managed-session-records.js';

const check = (id: string) => () => assertManagedSessionStableId(id, 'id');

describe('managed session stable ids', () => {
  it.each([
    'tx-1',
    '550e8400-e29b-41d4-a716-446655440000',
    ' a~',
    'ü',
    '中文',
    '😀',
  ])('accepts %j', (id) => {
    expect(check(id)()).toBe(id);
  });

  it.each([
    ['\ud800', 'id must be valid UTF-8 text.'],
    ['a\udc00b', 'id must be valid UTF-8 text.'],
    ['é', 'id must use NFC normalization.'],
    ['a\u007f', 'id must not contain control characters.'],
  ])('refuses %j', (id, message) => {
    expect(check(id)).toThrow(message);
  });
});
