/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { expect, it } from 'vitest';
import { managedExtensionEnvironment } from './managed-extension-environment.js';

it('inherits only execution essentials and the selected extension settings', () => {
  const inherited = {
    PATH: '/bin',
    HOME: '/private/operator',
    LANG: 'en_US.UTF-8',
    QWEN_MANAGED_TOKEN: 'runtime-token',
    OTHER_EXTENSION_SECRET: 'other-secret',
    NODE_OPTIONS: '--require /private/preload.js',
  };
  expect(
    managedExtensionEnvironment(inherited, '/workspace/session', {
      SELECTED_SECRET: 'selected',
      QWEN_EXTENSION_ROOT: '/private/package',
    }),
  ).toEqual({
    PATH: '/bin',
    LANG: 'en_US.UTF-8',
    HOME: '/workspace/session',
    USERPROFILE: '/workspace/session',
    SELECTED_SECRET: 'selected',
    QWEN_EXTENSION_ROOT: '/private/package',
    PYTHONDONTWRITEBYTECODE: '1',
  });
  expect(inherited.HOME).toBe('/private/operator');
});

it('preserves container HOME and USERPROFILE when preserveHome is enabled while still stripping secrets', () => {
  const inherited = {
    PATH: '/bin',
    HOME: '/root',
    LANG: 'en_US.UTF-8',
    QWEN_MANAGED_TOKEN: 'runtime-token',
    NODE_OPTIONS: '--require /private/preload.js',
  };
  expect(
    managedExtensionEnvironment(
      inherited,
      '/workspace/session',
      { SELECTED_SECRET: 'selected' },
      { preserveHome: true },
    ),
  ).toEqual({
    PATH: '/bin',
    LANG: 'en_US.UTF-8',
    HOME: '/root',
    USERPROFILE: '/root',
    SELECTED_SECRET: 'selected',
    PYTHONDONTWRITEBYTECODE: '1',
  });
  expect(
    managedExtensionEnvironment(
      { PATH: '/bin', HOME: '' },
      '/workspace/session',
      {},
      { preserveHome: true },
    ),
  ).toEqual({
    PATH: '/bin',
    HOME: '/workspace/session',
    USERPROFILE: '/workspace/session',
    PYTHONDONTWRITEBYTECODE: '1',
  });
  expect(
    managedExtensionEnvironment(
      inherited,
      '/workspace/session',
      { HOME: '/custom/home' },
      { preserveHome: true },
    )['HOME'],
  ).toBe('/custom/home');
});
