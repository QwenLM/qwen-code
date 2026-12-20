/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/// <reference types="vitest/globals" />

import type * as osActual from 'node:os';

vi.mock('os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof osActual>();
  return {
    ...actualOs,
    homedir: vi.fn(() => '/mock/home/user'),
    platform: vi.fn(() => 'linux'),
  };
});

vi.mock('node:os', async (importOriginal) => {
  const actualOs = await importOriginal<typeof osActual>();
  return {
    ...actualOs,
    homedir: vi.fn(() => '/mock/home/user'),
    platform: vi.fn(() => 'linux'),
  };
});

vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  isWorkspaceTrusted: vi
    .fn()
    .mockReturnValue({ isTrusted: true, source: 'file' }),
}));

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import * as fs from 'node:fs';
import {
  getUserSettingsPath,
  getSettingsWarnings,
  loadSettings,
} from '@qwen-code/settings/config/settings.js';

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

delete process.env['QWEN_HOME'];
const USER_SETTINGS_PATH = getUserSettingsPath();
const MOCK_WORKSPACE_DIR = '/mock/workspace';
const MOCK_WORKSPACE_SETTINGS_PATH = `${MOCK_WORKSPACE_DIR}/.qwen/settings.json`;

const fsOverrides = vi.hoisted(() => () => ({
  existsSync: vi.fn(),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  renameSync: vi.fn(),
  copyFileSync: vi.fn(),
  lstatSync: vi.fn(),
  fstatSync: vi.fn(),
  openSync: vi.fn(),
  closeSync: vi.fn(),
  fchmodSync: vi.fn(),
  chmodSync: vi.fn(),
  ftruncateSync: vi.fn(),
  mkdirSync: vi.fn(),
  mkdtempSync: vi.fn((prefix: string) => `${prefix}test`),
  rmSync: vi.fn(),
  statSync: vi.fn(() => ({
    isDirectory: () => false,
    isFile: () => true,
    mode: 0o600,
  })),
  realpathSync: vi.fn((p: unknown) => String(p)),
}));

vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof fs>()),
  ...fsOverrides(),
}));

vi.mock('fs', async (importOriginal) => ({
  ...(await importOriginal<typeof fs>()),
  ...fsOverrides(),
}));

vi.mock('./extension.js', () => ({ disableExtension: vi.fn() }));

vi.mock('strip-json-comments', () => ({
  default: vi.fn((content) => content),
}));

describe('root autofixPr scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (fs.existsSync as Mock).mockReturnValue(true);
  });

  it('keeps root autofixPr operator-only in merged settings', () => {
    (fs.readFileSync as Mock).mockImplementation(
      (p: fs.PathOrFileDescriptor) => {
        if (p === USER_SETTINGS_PATH)
          return JSON.stringify({
            autofixPr: {
              defaultInstructions: 'user instructions',
              autoCompressBeforeRound: true,
              maxPushes: 15,
            },
          });
        if (p === MOCK_WORKSPACE_SETTINGS_PATH)
          return JSON.stringify({
            autofixPr: {
              defaultInstructions: 'workspace instructions',
              autoCompressBeforeRound: false,
              maxPushes: 99,
            },
          });
        return '{}';
      },
    );

    const settings = loadSettings(MOCK_WORKSPACE_DIR);

    expect(settings.merged.autofixPr).toEqual({
      defaultInstructions: 'user instructions',
      autoCompressBeforeRound: true,
      maxPushes: 15,
    });
    expect(
      getSettingsWarnings(settings).some((warning) =>
        warning.includes('autofixPr'),
      ),
    ).toBe(true);
  });
});
