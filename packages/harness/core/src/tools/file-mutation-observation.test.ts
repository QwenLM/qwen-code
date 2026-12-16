/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { fileMutationObservation } from './file-mutation-observation.js';

describe('file mutation measurement', () => {
  it('counts actual insertions and removals, not net growth or tool output', () => {
    expect(fileMutationObservation('abc', 'axc', false)).toEqual({ operation: 'update', unit: 'unicode_code_points_lf_normalized', added_chars: 1, removed_chars: 1, changed_chars: 2 });
    expect(fileMutationObservation('', '你😀', true)).toMatchObject({ operation: 'create', added_chars: 2, removed_chars: 0 });
  });
  it('counts an identical rewrite as measured zero without exposing text', () => {
    expect(fileMutationObservation('secret', 'secret', false)).toMatchObject({ changed_chars: 0 });
    expect(JSON.stringify(fileMutationObservation('secret', 'changed', false))).not.toContain('secret');
  });
  it('consistently measures logical LF text for new, LF and CRLF files', () => {
    expect(fileMutationObservation('', 'a\r\n', true)).toMatchObject({ added_chars: 2, unit: 'unicode_code_points_lf_normalized' });
    expect(fileMutationObservation('a\n', 'a\r\n', false)).toMatchObject({ changed_chars: 0 });
    expect(fileMutationObservation('a\r\n', 'a\n', false)).toMatchObject({ changed_chars: 0 });
  });
});
