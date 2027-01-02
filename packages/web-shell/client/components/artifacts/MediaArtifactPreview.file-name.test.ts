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

  it('splits drive-less Windows paths relative to a Windows workspace root', () => {
    expect(fileName('src\\assets\\logo.png', 'C:\\project')).toBe('logo.png');
    expect(fileExtensionLabel('docs\\v1.2\\Makefile', 'C:\\project')).toBe(
      'FILE',
    );
    expect(
      fileExtensionLabel('src\\assets\\logo.png', '\\\\server\\share'),
    ).toBe('PNG');
    expect(fileName('src/foo\\bar.png', '/project')).toBe('foo\\bar.png');
    expect(fileExtensionLabel('src/foo.bar\\baz', '/project')).toBe('BAR');
  });
});
