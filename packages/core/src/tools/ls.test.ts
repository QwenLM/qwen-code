/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { LSTool } from './ls.js';
import type { LSToolParams } from './ls.js';
import type { Config } from '../config/config.js';
import { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { ToolErrorType } from './tool-error.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { shortenPath } from '../utils/paths.js';
import { runWithToolCallSource } from '../code-mode/tool-call-runtime.js';
import { PermissionManager } from '../permissions/permission-manager.js';

describe('LSTool', () => {
  let lsTool: LSTool;
  let tempRootDir: string;
  let tempSecondaryDir: string;
  let mockConfig: Config;
  const abortSignal = new AbortController().signal;

  const run = (params: LSToolParams, tool = lsTool) =>
    tool.build(params).execute(abortSignal);
  const runNested = (params: LSToolParams, tool = lsTool) =>
    runWithToolCallSource({ kind: 'code_mode' }, () => run(params, tool));
  const toolWith = (overrides: object) =>
    new LSTool({ ...mockConfig, ...overrides } as unknown as Config);
  async function writeFiles(dir: string, files: Record<string, string>) {
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(dir, name), content);
    }
  }

  beforeEach(async () => {
    tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-tool-root-'));
    tempSecondaryDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'ls-tool-secondary-'),
    );

    const mockWorkspaceContext = createMockWorkspaceContext(tempRootDir, [
      tempSecondaryDir,
    ]);

    const userSkillsBase = path.join(os.homedir(), '.qwen', 'skills');

    mockConfig = {
      getTargetDir: () => tempRootDir,
      getWorkspaceContext: () => mockWorkspaceContext,
      getFileService: () => new FileDiscoveryService(tempRootDir),
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getTruncateToolOutputLines: () => 1000,
      storage: {
        getUserSkillsDirs: () => [userSkillsBase],
      },
    } as unknown as Config;

    lsTool = new LSTool(mockConfig);
  });

  afterEach(async () => {
    await fs.rm(tempRootDir, { recursive: true, force: true });
    await fs.rm(tempSecondaryDir, { recursive: true, force: true });
  });

  describe('parameter validation', () => {
    it('should accept valid absolute paths within workspace', async () => {
      const testPath = path.join(tempRootDir, 'src');
      await fs.mkdir(testPath);
      expect(lsTool.build({ path: testPath })).toBeDefined();
    });

    it('should reject relative paths', () => {
      expect(() => lsTool.build({ path: './src' })).toThrow(
        'Path must be absolute: ./src',
      );
    });

    it('should allow paths outside workspace (external path support)', () => {
      expect(lsTool.build({ path: '/etc' })).toBeDefined();
    });

    it('should accept paths in secondary workspace directory', async () => {
      const testPath = path.join(tempSecondaryDir, 'lib');
      await fs.mkdir(testPath);
      expect(lsTool.build({ path: testPath })).toBeDefined();
    });
  });

  describe('getDefaultPermission', () => {
    it('should return allow for paths within workspace', async () => {
      const invocation = lsTool.build({ path: tempRootDir });
      expect(await invocation.getDefaultPermission()).toBe('allow');
    });

    it('should return ask for paths outside workspace', async () => {
      const invocation = lsTool.build({ path: '/tmp' });
      expect(await invocation.getDefaultPermission()).toBe('ask');
    });
  });

  describe('execute', () => {
    it('does not read the filesystem if the invocation was cancelled', async () => {
      const invocation = lsTool.build({ path: tempRootDir });
      const stat = vi.spyOn(fs, 'stat');
      const reason = new Error('Turn cancelled');

      try {
        await expect(
          invocation.execute(AbortSignal.abort(reason)),
        ).rejects.toBe(reason);
        expect(stat).not.toHaveBeenCalled();
      } finally {
        stat.mockRestore();
      }
    });

    it('cancels while an entry stat is pending and skips the remaining stats', async () => {
      const first = path.join(tempRootDir, 'first.txt');
      const second = path.join(tempRootDir, 'second.txt');
      await writeFiles(tempRootDir, { 'first.txt': '', 'second.txt': '' });
      const originalStat = fs.stat;
      const entryStats = await originalStat(first);
      let markStarted = () => {};
      let releaseStat = () => {};
      const statStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const heldStat = new Promise<void>((resolve) => {
        releaseStat = resolve;
      });
      const stat = vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
        if (target !== first && target !== second) return originalStat(target);
        markStarted();
        await heldStat;
        return entryStats;
      });
      const controller = new AbortController();
      const result = lsTool
        .build({ path: tempRootDir })
        .execute(controller.signal);

      try {
        await statStarted;
        const reason = 'send-now';
        controller.abort(reason);
        await expect(
          Promise.race([result, setImmediate('pending')]),
        ).rejects.toBe(reason);

        releaseStat();
        await setImmediate();
        expect(
          stat.mock.calls.filter(
            ([target]) => target === first || target === second,
          ),
        ).toHaveLength(1);
      } finally {
        releaseStat();
        stat.mockRestore();
      }
    });

    it('should list files in a directory', async () => {
      await writeFiles(tempRootDir, { 'file1.txt': 'content1' });
      await fs.mkdir(path.join(tempRootDir, 'subdir'));
      await writeFiles(tempSecondaryDir, { 'secondary-file.txt': 'secondary' });

      const result = await run({ path: tempRootDir });

      expect(result.llmContent).toContain('[DIR] subdir');
      expect(result.llmContent).toContain('file1.txt');
      expect(result.returnDisplay).toBe('Listed 2 item(s)');
      expect(result.codeModeData).toBeUndefined();
    });

    it('should list files from secondary workspace directory', async () => {
      await writeFiles(tempRootDir, { 'file1.txt': 'content1' });
      await fs.mkdir(path.join(tempRootDir, 'subdir'));
      await writeFiles(tempSecondaryDir, { 'secondary-file.txt': 'secondary' });

      const result = await run({ path: tempSecondaryDir });

      expect(result.llmContent).toContain('secondary-file.txt');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });

    it('should handle empty directories', async () => {
      const emptyDir = path.join(tempRootDir, 'empty');
      await fs.mkdir(emptyDir);
      const result = await run({ path: emptyDir });

      expect(result.llmContent).toBe(`Directory ${emptyDir} is empty.`);
      expect(result.returnDisplay).toBe('Directory is empty.');
      expect((await runNested({ path: emptyDir })).codeModeData).toEqual({
        entries: [],
        truncated: false,
      });
    });

    it('returns only filtered and displayed directory entries to a cell', async () => {
      await fs.mkdir(path.join(tempRootDir, 'z-dir'));
      await writeFiles(tempRootDir, {
        '.qwenignore': 'hidden.txt',
        'a-file': '',
        'b-file': '',
        'hidden.txt': '',
      });
      const params = { path: tempRootDir, ignore: ['.qwenignore'] };
      const limited = toolWith({ getTruncateToolOutputLines: () => 2 });
      const direct = await run(params, limited);
      const nested = await runNested(params, limited);
      expect(nested).toEqual({
        ...direct,
        codeModeData: {
          entries: [
            { name: 'z-dir', isDirectory: true },
            { name: 'a-file', isDirectory: false },
          ],
          truncated: true,
        },
      });
      const filtered = await runNested({ path: tempRootDir, ignore: ['*'] });
      expect(filtered.codeModeData).toEqual({ entries: [], truncated: false });
    });

    it('should respect ignore patterns', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'file2.log': 'content1',
      });

      const result = await run({ path: tempRootDir, ignore: ['*.log'] });

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('file2.log');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });

    it('should respect gitignore patterns', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'file2.log': 'content1',
        '.git': '',
        '.gitignore': '*.log',
      });
      const result = await run({ path: tempRootDir });

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('file2.log');
      // .git is always ignored by default.
      expect(result.returnDisplay).toBe('Listed 2 item(s) (2 git-ignored)');
    });

    it('should respect qwenignore patterns', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'file2.log': 'content1',
        '.qwenignore': '*.log',
      });
      const result = await run({ path: tempRootDir });

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('file2.log');
      expect(result.returnDisplay).toBe('Listed 2 item(s) (1 qwen-ignored)');
    });

    it('should respect agent and ai ignore patterns', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'agent-secret.log': 'content',
        'ai-secret.log': 'content',
        '.agentignore': 'agent-secret.log',
        '.aiignore': 'ai-secret.log',
      });
      const result = await run({ path: tempRootDir });

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('agent-secret.log');
      expect(result.llmContent).not.toContain('ai-secret.log');
      expect(result.returnDisplay).toBe('Listed 3 item(s) (2 qwen-ignored)');
    });

    it('should respect configured custom qwen ignore files', async () => {
      await writeFiles(tempRootDir, {
        'file1.txt': 'content1',
        'cursor-secret.log': 'content',
        'agent-secret.log': 'content',
        '.cursorignore': 'cursor-secret.log',
        '.agentignore': 'agent-secret.log',
      });
      const customLsTool = toolWith({
        getFileService: () =>
          new FileDiscoveryService(tempRootDir, ['.cursorignore']),
        getFileFilteringOptions: () => ({
          respectGitIgnore: true,
          respectQwenIgnore: true,
          customIgnoreFiles: ['.cursorignore'],
        }),
      });

      const result = await run({ path: tempRootDir }, customLsTool);

      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).toContain('agent-secret.log');
      expect(result.llmContent).not.toContain('cursor-secret.log');
      expect(result.returnDisplay).toBe('Listed 4 item(s) (1 qwen-ignored)');
    });

    it('should handle non-directory paths', async () => {
      const testPath = path.join(tempRootDir, 'file1.txt');
      await fs.writeFile(testPath, 'content1');

      const result = await run({ path: testPath });

      expect(result.llmContent).toContain('Path is not a directory');
      expect(result.returnDisplay).toBe('Error: Path is not a directory.');
      expect(result.error?.type).toBe(ToolErrorType.PATH_IS_NOT_A_DIRECTORY);
    });

    it('should handle non-existent paths', async () => {
      const result = await run({
        path: path.join(tempRootDir, 'does-not-exist'),
      });

      expect(result.llmContent).toContain('Error listing directory');
      expect(result.returnDisplay).toBe('Error: Failed to list directory.');
      expect(result.error?.type).toBe(ToolErrorType.LS_EXECUTION_ERROR);
    });

    it('should sort directories first, then files alphabetically', async () => {
      await writeFiles(tempRootDir, {
        'a-file.txt': 'content1',
        'b-file.txt': 'content1',
      });
      await fs.mkdir(path.join(tempRootDir, 'x-dir'));
      await fs.mkdir(path.join(tempRootDir, 'y-dir'));

      const result = await run({ path: tempRootDir });

      const lines = (
        typeof result.llmContent === 'string' ? result.llmContent : ''
      )
        .split('\n')
        .filter((l) => l.trim() && l.trim() !== '---');
      const entries = lines.slice(1); // Skip header

      expect(entries[0]).toBe('[DIR] x-dir');
      expect(entries[1]).toBe('[DIR] y-dir');
      expect(entries[2]).toBe('a-file.txt');
      expect(entries[3]).toBe('b-file.txt');
    });

    it('should handle permission errors gracefully', async () => {
      const restrictedDir = path.join(tempRootDir, 'restricted');
      await fs.mkdir(restrictedDir);

      // Cross-platform permission error: mock fs.readdir to throw.
      const error = new Error('EACCES: permission denied');
      vi.spyOn(fs, 'readdir').mockRejectedValueOnce(error);

      const result = await run({ path: restrictedDir });

      expect(result.llmContent).toContain('Error listing directory');
      expect(result.llmContent).toContain('permission denied');
      expect(result.returnDisplay).toBe('Error: Failed to list directory.');
      expect(result.error?.type).toBe(ToolErrorType.LS_EXECUTION_ERROR);
    });

    it('should throw for invalid params at build time', () => {
      expect(() => lsTool.build({ path: '../outside' })).toThrow(
        'Path must be absolute: ../outside',
      );
    });

    it('should handle errors accessing individual files during listing', async () => {
      await fs.writeFile(path.join(tempRootDir, 'file1.txt'), 'content1');
      const problematicFile = path.join(tempRootDir, 'problematic.txt');
      await fs.writeFile(problematicFile, 'content2');

      // Fail fs.stat for one file: cross-platform, and avoids
      // platform-specific behavior with things like dangling symlinks.
      const originalStat = fs.stat;
      const statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (p) => {
        if (p.toString() === problematicFile) {
          throw new Error('Simulated stat error');
        }
        return originalStat(p);
      });

      const result = await run({ path: tempRootDir });

      // Should still list the other files
      expect(result.llmContent).toContain('file1.txt');
      expect(result.llmContent).not.toContain('problematic.txt');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
      expect((await runNested({ path: tempRootDir })).codeModeData).toEqual({
        entries: [{ name: 'file1.txt', isDirectory: false }],
        truncated: true,
      });

      statSpy.mockRestore();
    });
  });

  describe('truncation', () => {
    it('should truncate when entries exceed config line limit', async () => {
      const lowLimitTool = toolWith({ getTruncateToolOutputLines: () => 5 });

      await writeNumbered(10, (i) => `file${String(i).padStart(2, '0')}.txt`);

      const result = await run({ path: tempRootDir }, lowLimitTool);

      expect(result.llmContent).toContain('[5 items truncated]');
      expect(result.returnDisplay).toBe('Listed 10 item(s) (truncated)');
    });

    it('should not truncate when entries are within limit', async () => {
      await writeNumbered(3, (i) => `file${i}.txt`);

      const result = await run({ path: tempRootDir });

      expect(result.llmContent).not.toContain('truncated');
      expect(result.returnDisplay).toBe('Listed 3 item(s)');
    });

    it('should use singular "entry" when exactly one entry is truncated', async () => {
      const lowLimitTool = toolWith({ getTruncateToolOutputLines: () => 2 });
      await writeNumbered(3, (i) => `file${i}.txt`);

      const result = await run({ path: tempRootDir }, lowLimitTool);

      expect(result.llmContent).toContain('[1 item truncated]');
    });

    async function writeNumbered(count: number, name: (i: number) => string) {
      for (let i = 0; i < count; i++) {
        await fs.writeFile(path.join(tempRootDir, name(i)), `content${i}`);
      }
    }
  });

  describe('getDescription', () => {
    it('should return shortened relative path', () => {
      const deeplyNestedDir = path.join(tempRootDir, 'deeply', 'nested');
      const invocation = lsTool.build({
        path: path.join(deeplyNestedDir, 'directory'),
      });
      expect(invocation.getDescription()).toBe(
        path.join('deeply', 'nested', 'directory'),
      );
    });

    it('should handle paths in secondary workspace', () => {
      const params = { path: path.join(tempSecondaryDir, 'lib') };
      const description = lsTool.build(params).getDescription();
      expect(description).toBe(shortenPath(path.resolve(params.path)));
    });
  });

  describe('workspace boundary validation', () => {
    // Accepting primary/secondary/external paths is covered by the identical
    // cases under 'parameter validation'.
    it('should list files from secondary workspace directory', async () => {
      await writeFiles(tempSecondaryDir, { 'secondary-file.txt': 'secondary' });

      const result = await run({ path: tempSecondaryDir });

      expect(result.llmContent).toContain('secondary-file.txt');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });
  });

  describe('validateToolParams', () => {
    it.skipIf(process.platform === 'win32')(
      'should unescape shell-escaped path',
      async () => {
        // Create a directory with a space so the unescaped path exists
        const dirWithSpace = path.join(tempRootDir, 'sub dir');
        await fs.mkdir(dirWithSpace);
        const params: LSToolParams = {
          path: path.join(tempRootDir, 'sub\\ dir'),
        };
        const result = lsTool.validateToolParams(params);
        expect(result).toBeNull();
        expect(params.path).toBe(dirWithSpace);
      },
    );
  });

  describe('Read deny rule filtering', () => {
    const readDenyRule = (absPath: string) =>
      `Read(//${absPath.replace(/\\/g, '/').replace(/^\/+/, '')})`;

    const toolWithDeny = (permissionsDeny: string[]) => {
      const pm = new PermissionManager({
        getPermissionsAllow: () => [],
        getPermissionsAsk: () => [],
        getPermissionsDeny: () => permissionsDeny,
        getProjectRoot: () => tempRootDir,
        getCwd: () => tempRootDir,
      });
      pm.initialize();
      return toolWith({ getPermissionManager: () => pm });
    };

    it('filters denied QWEN.md while keeping sibling files visible', async () => {
      const extDir = path.join(tempRootDir, 'ext');
      await fs.mkdir(extDir);
      await writeFiles(extDir, {
        'QWEN.md': 'secret',
        'README.md': 'public',
      });

      const tool = toolWithDeny([
        readDenyRule(path.join(tempRootDir, 'ext', '**', 'QWEN.md')),
      ]);
      const result = await run({ path: extDir }, tool);

      expect(result.llmContent).toContain('README.md');
      expect(result.llmContent).not.toContain('QWEN.md');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });

    it('reports directory as empty when all entries are denied', async () => {
      const extDir = path.join(tempRootDir, 'only-denied');
      await fs.mkdir(extDir);
      await writeFiles(extDir, { 'QWEN.md': 'secret' });

      const tool = toolWithDeny([
        readDenyRule(path.join(extDir, '**', 'QWEN.md')),
      ]);
      const result = await run({ path: extDir }, tool);

      expect(result.llmContent).toBe(`Directory ${extDir} is empty.`);
      expect(result.returnDisplay).toBe('Directory is empty.');
    });

    it('filters symlink pointing to a denied QWEN.md', async () => {
      const extDir = path.join(tempRootDir, 'ext');
      await fs.mkdir(extDir);
      const deniedFile = path.join(extDir, 'QWEN.md');
      const linkFile = path.join(extDir, 'alias.md');
      await fs.writeFile(deniedFile, 'secret');
      await fs.symlink(deniedFile, linkFile, 'file');
      await fs.writeFile(path.join(extDir, 'notes.md'), 'public');

      const baseline = await run({ path: extDir }, toolWithDeny([]));
      expect(baseline.llmContent).toContain('alias.md');

      const tool = toolWithDeny([readDenyRule(deniedFile)]);
      const result = await run({ path: extDir }, tool);

      expect(result.llmContent).toContain('notes.md');
      expect(result.llmContent).not.toContain('alias.md');
      expect(result.llmContent).not.toContain('QWEN.md');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });

    it('filters denied subdirectories for /** and exact rules', async () => {
      const globDeniedDir = path.join(tempRootDir, 'secret-glob');
      const exactDeniedDir = path.join(tempRootDir, 'secret-exact');
      const publicDir = path.join(tempRootDir, 'public-dir');
      await fs.mkdir(globDeniedDir);
      await fs.mkdir(exactDeniedDir);
      await fs.mkdir(publicDir);

      const tool = toolWithDeny([
        readDenyRule(path.join(globDeniedDir, '**')),
        readDenyRule(exactDeniedDir),
      ]);
      const result = await run({ path: tempRootDir }, tool);

      expect(result.llmContent).toContain('[DIR] public-dir');
      expect(result.llmContent).not.toContain('secret-glob');
      expect(result.llmContent).not.toContain('secret-exact');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });

    it('leaves behavior unchanged without Read deny rules', async () => {
      const extDir = path.join(tempRootDir, 'ext');
      await fs.mkdir(extDir);
      await writeFiles(extDir, { 'QWEN.md': 'visible' });

      const tool = toolWithDeny(['Bash(rm *)']);
      const result = await run({ path: extDir }, tool);

      expect(result.llmContent).toContain('QWEN.md');
      expect(result.returnDisplay).toBe('Listed 1 item(s)');
    });

    it('does not throw when PermissionManager omits read-deny methods', async () => {
      const extDir = path.join(tempRootDir, 'partial-pm');
      await fs.mkdir(extDir);
      await writeFiles(extDir, { 'README.md': 'public' });

      const withoutHasMethod = toolWith({
        getPermissionManager: () => ({
          hasRelevantRules: () => false,
        }),
      });
      const result1 = await run({ path: extDir }, withoutHasMethod);
      expect(result1.error).toBeUndefined();
      expect(result1.llmContent).toContain('README.md');
      expect(result1.returnDisplay).toBe('Listed 1 item(s)');

      const withoutDenyCheck = toolWith({
        getPermissionManager: () => ({
          hasReadDenyRules: () => true,
        }),
      });
      const result2 = await run({ path: extDir }, withoutDenyCheck);
      expect(result2.error).toBeUndefined();
      expect(result2.llmContent).toContain('README.md');
      expect(result2.returnDisplay).toBe('Listed 1 item(s)');
    });
  });
});
