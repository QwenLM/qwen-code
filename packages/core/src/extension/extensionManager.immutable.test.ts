/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtensionStore } from './extension-store.js';
import { ExtensionManager } from './extensionManager.js';

describe('ExtensionManager with an immutable store', () => {
  let tempWorkspaceDir: string;
  let userExtensionsDir: string;
  beforeEach(() => {
    tempWorkspaceDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-immutable-'),
    );
    const home = path.join(tempWorkspaceDir, '.qwen');
    vi.stubEnv('QWEN_HOME', home);
    userExtensionsDir = path.join(home, 'extensions');
    fs.mkdirSync(userExtensionsDir, { recursive: true });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tempWorkspaceDir, { recursive: true, force: true });
  });
  function createExtensionManager() {
    return new ExtensionManager({
      workspaceDir: tempWorkspaceDir,
      isWorkspaceTrusted: true,
      extensionStore: new ExtensionStore({ extensionsDir: userExtensionsDir }),
    });
  }

  it('allows an immutable reader to update independent writable preferences', async () => {
    vi.stubEnv('QWEN_CODE_IMMUTABLE_EXTENSION_STORE', '1');
    const manager = createExtensionManager();
    manager.setExtensionScope('demo', 'user');
    manager.setMcpServerDisabled('demo', 'srv', true);
    const fresh = createExtensionManager();
    expect(fresh.getExtensionScope('demo')).toBe('user');
    expect(fresh.getDisabledMcpServers('demo')).toEqual(['srv']);
  });

  it('rejects immutable installs before creating a directory or requesting consent', async () => {
    vi.stubEnv('QWEN_CODE_IMMUTABLE_EXTENSION_STORE', '1');
    fs.rmdirSync(userExtensionsDir);
    const manager = createExtensionManager();
    await manager.refreshCache();
    const consent = vi.fn(async () => {});
    await expect(
      manager.installExtension(
        { type: 'local', source: tempWorkspaceDir },
        consent,
      ),
    ).rejects.toThrow('Immutable extension store');
    expect(consent).not.toHaveBeenCalled();
    expect(fs.existsSync(userExtensionsDir)).toBe(false);
  });
});
