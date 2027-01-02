/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { fileExtensionLabel } from './artifactUtils';
import { fileName } from './MediaArtifactPreview';

describe('workspace file display names', () => {
  it('preserves POSIX literal backslashes in file names', () => {
    expect(fileName('/project/src/foo\\bar.png')).toBe('foo\\bar.png');
    expect(fileExtensionLabel('/project/src/foo.bar\\baz')).toBe('BAR');
  });

  it('normalizes Windows absolute paths to their base name', () => {
    expect(fileName('C:\\project\\src\\foo.png')).toBe('foo.png');
    expect(fileName('\\\\server\\share\\foo.png')).toBe('foo.png');
  });
});
