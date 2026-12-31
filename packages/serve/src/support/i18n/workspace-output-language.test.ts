/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { persistWorkspaceOutputLanguage } from './languageUtils.js';

it('restores the project rule on failed writes and protects local edits', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-language-'));
  const file = path.join(cwd, '.qwen', 'output-language.md');
  const fail = () => {
    throw new Error('save failed');
  };
  try {
    expect(() => persistWorkspaceOutputLanguage(cwd, 'French', fail)).toThrow(
      'save failed',
    );
    expect(fs.existsSync(file)).toBe(false);
    persistWorkspaceOutputLanguage(cwd, 'Chinese', () => {});
    const original = fs.readFileSync(file, 'utf8');
    expect(original).toContain('**Chinese**');
    expect(() => persistWorkspaceOutputLanguage(cwd, undefined, fail)).toThrow(
      'save failed',
    );
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    fs.appendFileSync(file, 'custom');
    expect(() => persistWorkspaceOutputLanguage(cwd, 'auto', fail)).toThrow(
      'custom',
    );
    expect(fs.readFileSync(file, 'utf8')).toBe(original + 'custom');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
