/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// #19637: the other-drive clause of the containment guard is unreachable on a
// POSIX host, because path.relative between two absolute POSIX paths never
// returns an absolute result. Running the module against win32 path semantics
// pins it without a Windows runner: path.win32.relative('C:\\ws', 'D:\\other')
// is 'D:\\other', which only path.isAbsolute can classify as an escape.
vi.mock('node:path', async () => {
  const actual = await vi.importActual<typeof import('node:path')>('node:path');
  const win32 = actual.win32;
  return { ...win32, default: win32 };
});

vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: () => {},
    warn: () => {},
    error: () => {},
  }),
}));
vi.mock('@qwen-code/settings/config/settings.js', () => ({
  loadSettings: vi.fn(() => ({ merged: {} })),
  reloadEnvironment: vi.fn(() => ({ updatedKeys: [], removedKeys: [] })),
}));
vi.mock('../config/settings-cache.js', () => ({
  loadSettingsCached: vi.fn(() => ({ merged: {} })),
}));

const { isDaemonOwnWorkspace, isContainedRelative, isSameWorkspaceRoot } =
  await import('./workspace-settings.js');

describe('workspace-settings boundary under win32 path semantics', () => {
  it('treats a target on another drive as foreign', () => {
    expect(path.relative('C:\\ws', 'D:\\other')).toBe('D:\\other');
    expect(isContainedRelative('D:\\other')).toBe(false);
    expect(isDaemonOwnWorkspace('C:\\ws', 'D:\\other')).toBe(false);
    expect(isSameWorkspaceRoot('C:\\ws', 'D:\\other')).toBe(false);
  });

  it('still separates a parent walk from a ..name child on the same drive', () => {
    expect(isDaemonOwnWorkspace('C:\\ws', 'C:\\ws')).toBe(true);
    expect(isDaemonOwnWorkspace('C:\\ws', 'C:\\ws\\packages\\api')).toBe(true);
    expect(isDaemonOwnWorkspace('C:\\ws', 'C:\\ws\\..config')).toBe(true);
    expect(isDaemonOwnWorkspace('C:\\ws', 'C:\\other')).toBe(false);
    expect(isDaemonOwnWorkspace('C:\\ws', 'C:\\')).toBe(false);
  });
});
