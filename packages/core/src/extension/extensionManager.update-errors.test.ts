/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionManager,
  ExtensionUpdateState,
  type Extension,
} from './extensionManager.js';

const listRemote = vi.hoisted(() => vi.fn());

vi.mock('simple-git', async (importOriginal) => ({
  ...(await importOriginal<typeof import('simple-git')>()),
  simpleGit: () => ({ env: () => ({ listRemote }), listRemote }),
}));

describe('Git extension update errors', () => {
  const manager = new ExtensionManager({ isWorkspaceTrusted: true });
  const extension: Extension = {
    id: 'my-extension',
    name: 'my-extension',
    version: '1.0.0',
    path: process.cwd(),
    config: { name: 'my-extension', version: '1.0.0' },
    isActive: true,
    contextFiles: [],
    installMetadata: {
      type: 'git',
      source: 'https://github.com/team/extension.git',
      gitCommit: 'local-hash',
    },
  };

  afterEach(() => {
    listRemote.mockReset();
    vi.unstubAllEnvs();
  });

  it.each([
    [
      "fatal: Authentication failed for 'https://git.example.com/repo'",
      true,
      ['git_credentials_required'],
    ],
    [
      "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled",
      true,
      ['git_credentials_required'],
    ],
    [
      "fatal: unable to access 'https://git.example.com/repo': The requested URL returned error: 401",
      true,
      ['git_credentials_required'],
    ],
    [
      "fatal: unable to access 'https://git.example.com/repo': The requested URL returned error: 401 Unauthorized",
      true,
      ['git_credentials_required'],
    ],
    [
      "fatal: unable to access 'https://git.example.com/repo': The requested URL returned error: 401 Unauthorized",
      false,
      [],
    ],
    [
      "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled",
      false,
      [],
    ],
    [
      "fatal: could not read Password for 'https://git.example.com': terminal prompts disabled",
      false,
      [],
    ],
    ['fatal: unable to connect to git.example.com', true, []],
  ] as const)(
    'reports the startup update state for %s (credential supplied: %s)',
    async (message, hasCredential, expected) => {
      vi.stubEnv('GITHUB_TOKEN', hasCredential ? 'test-token' : undefined);
      listRemote.mockRejectedValueOnce(new Error(message));
      const callback = vi.fn();

      await manager.checkForAllExtensionUpdates(
        callback,
        undefined,
        undefined,
        [extension],
      );

      expect(callback).toHaveBeenLastCalledWith(
        'my-extension',
        ExtensionUpdateState.ERROR,
        ...expected,
      );
      expect(listRemote).toHaveBeenCalledOnce();
    },
  );
});
