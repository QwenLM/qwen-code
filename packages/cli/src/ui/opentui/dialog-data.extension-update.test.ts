/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sibling of dialog-data.test.ts. These actions resolve their target through
 * `getExtensionsForUpdate()` and need `checkForExtensionUpdate` stubbed to
 * report an available update, while dialog-data.test.ts drives the real one on
 * its not-updatable path — so the stub lives here rather than being imposed on
 * that whole suite, which also sits near the test-file size limit.
 */

import { describe, it, expect, vi } from 'vitest';

const mockCheckForExtensionUpdate = vi.hoisted(() => vi.fn());

vi.mock('@qwen-code/qwen-code-core/extension/github.js', () => ({
  checkForExtensionUpdate: mockCheckForExtensionUpdate,
}));

// theme.ts (via the dialog modules) builds a SyntaxStyle at module scope,
// which needs the OpenTUI native FFI — unavailable in the test runtime.
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import type { Config, Extension } from '@qwen-code/qwen-code-core';
import { ExtensionUpdateState } from '@qwen-code/qwen-code-core/extension/extensionManager.js';
import {
  applyExtensionUpdate,
  applyExtensionUpdateCheck,
} from './dialog-data.js';

const slot = {
  name: 'ext-a',
  id: 'id-slot',
  path: '/x/slot',
  isActive: true,
  versionSlot: '2.0.0-id-slot',
} as unknown as Extension;

const primary = {
  name: 'ext-a',
  id: 'id-primary',
  path: '/x/primary',
  isActive: true,
} as unknown as Extension;

function createFakeManager() {
  return {
    getExtensionsForUpdate: vi.fn(() => [primary]),
    updateExtension: vi.fn(async () => ({ warnings: [] })),
  };
}

/** The dialog lists the workspace-effective copy: the slot, not the primary. */
function extensionConfig(manager: unknown): Config {
  return {
    getExtensionManager: () => manager,
    getExtensions: () => [slot],
  } as unknown as Config;
}

describe('extension update actions on a shadowed global primary', () => {
  it('reports the primary as updatable instead of the slot', async () => {
    const manager = createFakeManager();
    mockCheckForExtensionUpdate.mockResolvedValue(
      ExtensionUpdateState.UPDATE_AVAILABLE,
    );

    const result = await applyExtensionUpdateCheck(
      extensionConfig(manager),
      'ext-a',
    );

    expect(mockCheckForExtensionUpdate).toHaveBeenCalledWith(primary, manager);
    expect(result.state).toBe('update-available');
  });

  it('hands the primary to updateExtension instead of the slot', async () => {
    const manager = createFakeManager();

    const result = await applyExtensionUpdate(
      extensionConfig(manager),
      'ext-a',
    );

    expect(manager.updateExtension).toHaveBeenCalledWith(
      primary,
      ExtensionUpdateState.UPDATE_AVAILABLE,
      expect.any(Function),
    );
    expect(result).toMatchObject({ changed: true, level: 'success' });
  });
});
