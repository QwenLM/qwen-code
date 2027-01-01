/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getConfigValue } from '../index.js';
import { isPdfWasmEnabled, PDF_WASM_FEATURE_ENV } from './pdfWasm.js';

vi.mock('../index.js', () => ({ getConfigValue: vi.fn() }));

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv(PDF_WASM_FEATURE_ENV, undefined);
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  { env: '1', setting: true, remote: false, expected: true },
  { env: '0', setting: false, remote: true, expected: false },
  { env: undefined, setting: true, remote: false, expected: true },
  { env: undefined, setting: false, remote: true, expected: false },
  { env: '1', setting: false, remote: true, expected: true },
  { env: '0', setting: true, remote: false, expected: false },
  { env: 'invalid', setting: false, remote: true, expected: false },
  { env: '1', setting: false, remote: undefined, expected: true },
  { env: 'true', setting: false, remote: undefined, expected: true },
  { env: ' TRUE ', setting: false, remote: undefined, expected: true },
  { env: '0', setting: true, remote: undefined, expected: false },
  { env: 'false', setting: true, remote: undefined, expected: false },
  { env: ' FALSE ', setting: true, remote: undefined, expected: false },
  { env: undefined, setting: true, remote: undefined, expected: true },
  { env: undefined, setting: false, remote: undefined, expected: false },
  { env: 'invalid', setting: true, remote: undefined, expected: true },
  { env: '', setting: false, remote: undefined, expected: false },
  { env: undefined, setting: undefined, remote: true, expected: true },
  { env: undefined, setting: undefined, remote: false, expected: false },
  { env: 'invalid', setting: undefined, remote: true, expected: true },
])(
  'resolves env=$env settings=$setting QCS=$remote to $expected',
  ({ env, setting, remote, expected }) => {
    vi.stubEnv(PDF_WASM_FEATURE_ENV, env);
    vi.mocked(getConfigValue).mockReturnValue(
      remote === undefined ? undefined : { enabled: remote },
    );
    expect(isPdfWasmEnabled(setting)).toBe(expected);
  },
);

it.each([
  { remote: undefined, expected: false },
  { remote: null, expected: false },
  { remote: {}, expected: false },
  { remote: { enabled: 'true' }, expected: false },
  { remote: '{"enabled":true}', expected: true },
  { remote: '{"enabled":false}', expected: false },
])(
  'preserves the QCS format and default when local settings are absent: $remote',
  ({ remote, expected }) => {
    vi.mocked(getConfigValue).mockReturnValue(remote);
    expect(isPdfWasmEnabled()).toBe(expected);
  },
);

it.each([
  undefined,
  null,
  {},
  { enabled: 'false' },
  { enabled: 0 },
  'invalid',
  'null',
  '[]',
])(
  'uses local configuration when QCS has no explicit boolean: %j',
  (remote) => {
    vi.mocked(getConfigValue).mockReturnValue(remote);
    expect(isPdfWasmEnabled(true)).toBe(true);
    vi.stubEnv(PDF_WASM_FEATURE_ENV, '0');
    expect(isPdfWasmEnabled(true)).toBe(false);
  },
);

it.each([
  { remote: '{"enabled":true}', env: '0', setting: false, expected: false },
  { remote: '{"enabled":false}', env: '1', setting: true, expected: true },
])(
  'honors local settings over an explicit QCS JSON string: $remote',
  ({ remote, env, setting, expected }) => {
    vi.mocked(getConfigValue).mockReturnValue(remote);
    vi.stubEnv(PDF_WASM_FEATURE_ENV, env);
    expect(isPdfWasmEnabled(setting)).toBe(expected);
  },
);
