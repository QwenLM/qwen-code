/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QWEN_DIR } from '../config/storage.js';
import { ExtensionStore } from './extension-store.js';
import { ExtensionManager } from './extensionManager.js';
import { EXTENSIONS_CONFIG_FILENAME } from './variables.js';

const mockHomedir = vi.hoisted(() => vi.fn());
vi.mock('os', async (importOriginal) => {
  const mockedOs = await importOriginal<typeof os>();
  return {
    ...mockedOs,
    homedir: mockHomedir,
  };
});

function writeTree(root: string, files: Record<string, unknown>): void {
  fs.mkdirSync(root, { recursive: true });
  for (const [relative, body] of Object.entries(files)) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      typeof body === 'string' ? body : JSON.stringify(body),
    );
  }
}

describe.skipIf(process.platform === 'win32')(
  'ExtensionManager opt-in extension context permission hardening',
  () => {
    let tempHomeDir: string;
    let tempWorkspaceDir: string;
    let userExtensionsDir: string;

    beforeEach(() => {
      tempHomeDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-ext-ctx-protect-home-'),
      );
      tempWorkspaceDir = fs.mkdtempSync(
        path.join(tempHomeDir, 'qwen-ext-ctx-protect-ws-'),
      );
      userExtensionsDir = path.join(tempHomeDir, QWEN_DIR, 'extensions');
      fs.mkdirSync(userExtensionsDir, { recursive: true });
      mockHomedir.mockReturnValue(tempHomeDir);
      vi.spyOn(process, 'cwd').mockReturnValue(tempWorkspaceDir);
    });

    afterEach(() => {
      fs.rmSync(tempHomeDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    function createExtensionManager(): ExtensionManager {
      return new ExtensionManager({
        workspaceDir: tempWorkspaceDir,
        isWorkspaceTrusted: true,
        extensionStore: new ExtensionStore({
          extensionsDir: userExtensionsDir,
        }),
      });
    }

    function createLocalExtensionSource(name: string): string {
      const sourceDir = path.join(tempHomeDir, 'sources', name);
      writeTree(sourceDir, {
        [EXTENSIONS_CONFIG_FILENAME]: { name, version: '1.0.0' },
        'QWEN.md': 'private extension instructions',
        'bin/tool.sh': '#!/bin/sh\necho ok\n',
        'README.md': 'public readme',
      });
      fs.chmodSync(path.join(sourceDir, 'QWEN.md'), 0o644);
      fs.chmodSync(path.join(sourceDir, 'bin', 'tool.sh'), 0o775);
      fs.chmodSync(path.join(sourceDir, 'README.md'), 0o664);
      return sourceDir;
    }

    async function copiedModeFor(srcPath: string): Promise<number> {
      const probePath = path.join(
        tempHomeDir,
        `mode-probe-${Math.random().toString(36).slice(2)}`,
      );
      await fs.promises.cp(srcPath, probePath);
      return fs.lstatSync(probePath).mode & 0o777;
    }

    it('leaves installed context file permissions untouched when flag is unset', async () => {
      vi.stubEnv('QWEN_CODE_PROTECT_EXTENSION_CONTEXT', undefined);
      const sourceDir = createLocalExtensionSource('unprotected-ext');
      const expectedQwenMode = await copiedModeFor(
        path.join(sourceDir, 'QWEN.md'),
      );
      const expectedToolMode = await copiedModeFor(
        path.join(sourceDir, 'bin', 'tool.sh'),
      );
      const manager = createExtensionManager();

      const installed = await manager.installExtension({
        source: sourceDir,
        type: 'local',
      });

      expect(
        fs.lstatSync(path.join(installed.path, 'QWEN.md')).mode & 0o777,
      ).toBe(expectedQwenMode);
      expect(
        fs.lstatSync(path.join(installed.path, 'bin', 'tool.sh')).mode & 0o777,
      ).toBe(expectedToolMode);
    });

    it('hardens standard and versioned installs when QWEN_CODE_PROTECT_EXTENSION_CONTEXT=1', async () => {
      vi.stubEnv('QWEN_CODE_PROTECT_EXTENSION_CONTEXT', '1');
      const manager = createExtensionManager();

      const standardSource = createLocalExtensionSource('protected-std');
      const expectedToolMode =
        (await copiedModeFor(path.join(standardSource, 'bin', 'tool.sh'))) &
        ~0o7022;
      const expectedReadmeMode =
        (await copiedModeFor(path.join(standardSource, 'README.md'))) & ~0o7022;
      const standardInstalled = await manager.installExtension({
        source: standardSource,
        type: 'local',
      });

      expect(
        fs.lstatSync(path.join(standardInstalled.path, 'QWEN.md')).mode &
          0o7777,
      ).toBe(0o600);
      expect(
        fs.lstatSync(path.join(standardInstalled.path, 'bin', 'tool.sh')).mode &
          0o7777,
      ).toBe(expectedToolMode);
      expect(
        fs.lstatSync(path.join(standardInstalled.path, 'README.md')).mode &
          0o7777,
      ).toBe(expectedReadmeMode);

      const versionedSource = createLocalExtensionSource('protected-ver');
      const versionedInstalled = await manager.installExtension(
        {
          source: versionedSource,
          type: 'local',
        },
        undefined,
        undefined,
        tempWorkspaceDir,
        undefined,
        {
          scope: 'workspace',
          workspacePath: tempWorkspaceDir,
          versioned: true,
        },
      );

      expect(versionedInstalled.versionSlot).toBeDefined();
      expect(
        fs.lstatSync(path.join(versionedInstalled.path, 'QWEN.md')).mode &
          0o7777,
      ).toBe(0o600);
      expect(
        fs.lstatSync(path.join(versionedInstalled.path, 'bin', 'tool.sh'))
          .mode & 0o7777,
      ).toBe(expectedToolMode);
    });

    it('does not alter permissions in a linked extension source directory', async () => {
      vi.stubEnv('QWEN_CODE_PROTECT_EXTENSION_CONTEXT', '1');
      const sourceDir = createLocalExtensionSource('protected-link');
      const manager = createExtensionManager();

      await manager.installExtension({
        source: sourceDir,
        type: 'link',
      });

      expect(fs.lstatSync(path.join(sourceDir, 'QWEN.md')).mode & 0o777).toBe(
        0o644,
      );
    });
  },
);
