/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsPromises from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core';
import { PermissionManager } from '@qwen-code/qwen-code-core/permissions/permission-manager.js';
import { FileDiscoveryService } from '@qwen-code/qwen-code-core/services/fileDiscoveryService.js';
import { StandardFileSystemService } from '@qwen-code/qwen-code-core/services/fileSystemService.js';
import { COMMON_IGNORE_PATTERNS } from '@qwen-code/qwen-code-core/utils/ignorePatterns.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleAtCommand, isAtReadDenied } from './atCommandProcessor.js';

describe('handleAtCommand read permission deny enforcement', () => {
  let testRootDir: string;
  let mockConfig: Config;
  let abortController: AbortController;
  const mockOnDebugMessage = vi.fn<(message: string) => void>();

  beforeEach(async () => {
    vi.resetAllMocks();
    const rawTmpDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'at-read-deny-test-'),
    );
    testRootDir = await fsPromises.realpath(rawTmpDir);
    abortController = new AbortController();

    await fsPromises.mkdir(path.join(testRootDir, 'private'), {
      recursive: true,
    });
    await fsPromises.mkdir(path.join(testRootDir, 'public'), {
      recursive: true,
    });
    await fsPromises.writeFile(
      path.join(testRootDir, 'private', 'secret.txt'),
      'TOP-SECRET-VALUE',
    );
    await fsPromises.writeFile(
      path.join(testRootDir, 'public', 'readme.txt'),
      'PUBLIC-CONTENT',
    );

    const permissionManager = new PermissionManager({
      getProjectRoot: () => testRootDir,
      getCwd: () => testRootDir,
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => ['Read(./private/**)'],
    });
    permissionManager.initialize();

    mockConfig = {
      getTargetDir: () => testRootDir,
      getProjectRoot: () => testRootDir,
      getTruncateToolOutputThreshold: () => 2500,
      getTruncateToolOutputLines: () => 500,
      getSessionId: () => 'test-session',
      isTrustedFolder: () => true,
      isSandboxed: () => false,
      getPermissionManager: () => permissionManager,
      getFileService: () => new FileDiscoveryService(testRootDir),
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getFileSystemService: () => new StandardFileSystemService(),
      getEnableRecursiveFileSearch: vi.fn(() => true),
      getWorkspaceContext: () => ({
        isPathWithinWorkspace: (p: string) => {
          const resolved = path.resolve(testRootDir, p);
          return (
            resolved === testRootDir ||
            resolved.startsWith(testRootDir + path.sep)
          );
        },
        getDirectories: () => [testRootDir],
      }),
      getMcpServers: () => ({}),
      getActiveExtensions: () => [],
      getToolRegistry: () => ({}),
      getDebugMode: () => false,
      getFileExclusions: () => ({
        getCoreIgnorePatterns: () => COMMON_IGNORE_PATTERNS,
        getReadManyFilesExcludes: () => [],
      }),
    } as unknown as Config;
  });

  afterEach(async () => {
    abortController.abort();
    await fsPromises.rm(testRootDir, { recursive: true, force: true });
  });

  it('skips files denied by Read(...) rules while still reading allowed files', async () => {
    const result = await handleAtCommand({
      query: 'Inspect @private/secret.txt and @public/readme.txt',
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 1,
      signal: abortController.signal,
    });

    expect(result.shouldProceed).toBe(true);
    const serialized = JSON.stringify(result.processedQuery);
    expect(serialized).not.toContain('TOP-SECRET-VALUE');
    expect(serialized).toContain('PUBLIC-CONTENT');
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      expect.stringContaining('denied by read permission rules'),
    );
  });

  it('blocks symlinks inside the workspace pointing to a Read-denied file', async () => {
    await fsPromises.symlink(
      path.join(testRootDir, 'private', 'secret.txt'),
      path.join(testRootDir, 'public', 'alias.txt'),
    );

    const result = await handleAtCommand({
      query: 'Inspect @public/alias.txt',
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 2,
      signal: abortController.signal,
    });

    expect(result.shouldProceed).toBe(true);
    expect(JSON.stringify(result.processedQuery)).not.toContain(
      'TOP-SECRET-VALUE',
    );
  });

  it('blocks symlinks located inside a Read-denied subtree even when their target is outside', async () => {
    const symlinkPath = path.join(testRootDir, 'private', 'link-to-public.txt');
    const targetPath = path.join(testRootDir, 'public', 'readme.txt');
    await fsPromises.symlink(targetPath, symlinkPath);

    expect(
      await isAtReadDenied(mockConfig, symlinkPath, false, targetPath),
    ).toBe(true);

    const result = await handleAtCommand({
      query: 'Inspect @private/link-to-public.txt',
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 21,
      signal: abortController.signal,
    });

    expect(result.shouldProceed).toBe(true);
    expect(JSON.stringify(result.processedQuery)).not.toContain(
      'PUBLIC-CONTENT',
    );
    expect(mockOnDebugMessage).toHaveBeenCalledWith(
      expect.stringContaining('denied by read permission rules'),
    );
  });

  it('blocks directory symlinks located inside a Read-denied subtree pointing to an allowed directory', async () => {
    const symlinkDir = path.join(testRootDir, 'private', 'public-link');
    const targetDir = path.join(testRootDir, 'public');
    await fsPromises.symlink(targetDir, symlinkDir);

    expect(await isAtReadDenied(mockConfig, symlinkDir, true, targetDir)).toBe(
      true,
    );

    const result = await handleAtCommand({
      query: 'List @private/public-link',
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 22,
      signal: abortController.signal,
    });

    expect(result.shouldProceed).toBe(true);
    expect(JSON.stringify(result.processedQuery)).not.toContain(
      'PUBLIC-CONTENT',
    );
  });

  it('blocks directory @-references when the directory subtree is Read-denied', async () => {
    expect(
      await isAtReadDenied(mockConfig, path.join(testRootDir, 'private'), true),
    ).toBe(true);
    expect(
      await isAtReadDenied(mockConfig, path.join(testRootDir, 'public'), true),
    ).toBe(false);

    const result = await handleAtCommand({
      query: 'List @private',
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 3,
      signal: abortController.signal,
    });

    expect(result.shouldProceed).toBe(true);
    expect(JSON.stringify(result.processedQuery)).not.toContain('secret.txt');
  });

  it('omits Read-denied nested subtrees when expanding an allowed parent directory', async () => {
    await fsPromises.mkdir(path.join(testRootDir, 'private', 'nested'), {
      recursive: true,
    });
    await fsPromises.writeFile(
      path.join(testRootDir, 'private', 'nested', 'deep-secret.txt'),
      'DEEP-SECRET',
    );

    const result = await handleAtCommand({
      // A trailing `@.` parses as a lone `@` (sentence-boundary rule), so the
      // directory has to be referenced as `@./` to actually be expanded.
      query: 'Inspect @./',
      config: mockConfig,
      onDebugMessage: mockOnDebugMessage,
      messageId: 4,
      signal: abortController.signal,
    });

    expect(result.shouldProceed).toBe(true);
    const serialized = JSON.stringify(result.processedQuery);
    expect(serialized).toContain('readme.txt');
    expect(serialized).not.toContain('secret.txt');
    expect(serialized).not.toContain('deep-secret.txt');
  });

  it('allows reads when PermissionManager is absent', async () => {
    const configWithoutPm = {
      ...mockConfig,
      getPermissionManager: undefined,
    } as unknown as Config;

    expect(
      await isAtReadDenied(
        configWithoutPm,
        path.join(testRootDir, 'private', 'secret.txt'),
        false,
      ),
    ).toBe(false);
  });
});
