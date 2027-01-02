/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment node
import { resolve } from 'node:path';
import { normalizePath } from 'vite';
import { describe, expect, it } from 'vitest';
import { TRANSCRIPT_STUBS } from '../../../vite.lib.config';
import * as real from './SideTaskQuoteButton';
import * as stub from './SideTaskQuoteButton.transcript-stub';

const MODULE_PATH = normalizePath(
  resolve(import.meta.dirname, './SideTaskQuoteButton.tsx'),
);
const STUB_PATH = normalizePath(
  resolve(import.meta.dirname, './SideTaskQuoteButton.transcript-stub.tsx'),
);

describe('SideTaskQuoteButton transcript stub', () => {
  it('mirrors the real export and is registered in TRANSCRIPT_STUBS', () => {
    expect(Object.keys(stub).sort()).toEqual(Object.keys(real).sort());
    expect(TRANSCRIPT_STUBS.get(MODULE_PATH)).toBe(STUB_PATH);
  });

  it('keeps the transcript component inert', () => {
    expect(stub.SideTaskQuoteButton({ content: 'Answer' })).toBeNull();
  });
});
