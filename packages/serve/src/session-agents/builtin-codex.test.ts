/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { codexPrompt } from './builtin-codex.js';

describe('codexPrompt', () => {
  it('strips an inline @codex mention and rejects non-requests', () => {
    expect(codexPrompt('@codex explain the tests')).toBe('explain the tests');
    expect(codexPrompt('please @codex fix the tests')).toBe(
      'please fix the tests',
    );
    expect(codexPrompt('@codex\n\nexplain')).toBe('explain');
    expect(codexPrompt('请@codex修一下')).toBe('请修一下');
    expect(codexPrompt('@Codex fix it')).toBe('fix it');
    expect(codexPrompt('@codex explain "@codex"')).toBe('explain "@codex"');
    expect(codexPrompt('explain "@codex" @codex', 17)).toBe('explain "@codex"');
    expect(codexPrompt('explain "@codex" @codex', 8)).toBeUndefined();
    expect(codexPrompt('@codex/foo')).toBeUndefined();
    expect(codexPrompt('@codex修/foo')).toBeUndefined();
    expect(codexPrompt('@codex')).toBeUndefined();
    expect(codexPrompt('@codex   ')).toBeUndefined();
    expect(codexPrompt('@codex-C hi')).toBeUndefined();
    expect(codexPrompt('explain')).toBeUndefined();
  });
});
