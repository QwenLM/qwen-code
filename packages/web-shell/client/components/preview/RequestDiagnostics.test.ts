/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { requestLine } from './RequestDiagnostics';

it('accepts only masked failure lines and never interpolates other fields', () => {
  const row = { method: 'GET', status: 404, path: '/*/*', ms: 0 };
  expect(requestLine({ ...row, body: 'secret' })).toBe('404 GET /*/* · 0 ms');
  for (const change of [
    { method: 'LEAK' },
    { status: 399 },
    { status: 600 },
    { status: 400.5 },
    { ms: NaN },
    { ms: -1 },
    { ms: Infinity },
    { path: '/alice' },
    { path: '/*?secret' },
    { path: '/*'.repeat(7) },
  ]) {
    expect(requestLine({ ...row, ...change })).toBeUndefined();
  }
});
