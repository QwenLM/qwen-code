/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import {
  checkPriorRead,
  isPriorReadExemptOverwritePath,
} from './priorReadEnforcement.js';
import { ToolErrorType } from './tool-error.js';
import { WriteFileTool } from './write-file.js';

describe('autofix-pr temporary exchange file prior-read exemption', () => {
  let rootDir: string;
  let cache: FileReadCache;
  let fsService: StandardFileSystemService;
  let writeTool: WriteFileTool;
  const abortSignal = new AbortController().signal;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prior-read-autofix-'));
    cache = new FileReadCache();
    fsService = new StandardFileSystemService();
    const mockConfig = {
      getTargetDir: () => rootDir,
      getProjectRoot: () => rootDir,
      getApprovalMode: () => ApprovalMode.YOLO,
      getFileSystemService: () => fsService,
      getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
      getFileReadCache: () => cache,
      getFileReadCacheDisabled: () => false,
      getFileHistoryService: () => ({ trackEdit: vi.fn() }),
      getCommitAttributionService: () => new CommitAttributionService(),
      getDefaultFileEncoding: () => undefined,
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getShellExecutionSandbox: () => undefined,
      getIdeMode: () => false,
      getDebugMode: () => false,
      getSessionId: () => 'test-session',
      isRecordArtifactEnabled: () => false,
      getUsageStatisticsEnabled: () => false,
      getTelemetryLogPromptsEnabled: () => false,
    } as unknown as Config;
    writeTool = new WriteFileTool(mockConfig);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function writeExisting(relPath: string, content: string): string {
    const absPath = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf-8');
    return absPath;
  }

  it.each([
    '/repo/.qwen/tmp/autofix-pr-123-brief.md',
    '/repo/.qwen/tmp/autofix-pr-123-plan.json',
    '/repo/.qwen/tmp/autofix-pr-123-instructions.txt',
    'C:\\Users\\dev\\repo\\.qwen\\tmp\\autofix-pr-42-brief.md',
    'C:\\Users\\dev\\repo\\.qwen\\tmp\\autofix-pr-42-plan.json',
    'C:\\Users\\dev\\repo\\.qwen\\tmp\\autofix-pr-42-instructions.txt',
  ])('matches exempt autofix-pr temp exchange path: %s', (candidate) => {
    expect(isPriorReadExemptOverwritePath(candidate)).toBe(true);
  });

  it.each([
    '/repo/.qwen/tmp/autofix-pr-123-state.json',
    '/repo/.qwen/tmp/autofix-pr-123-gate.json',
    '/repo/.qwen/tmp/autofix-pr-123/src/index.ts',
    '/repo/.qwen/tmp/autofix-pr-123-plan.json.bak',
    '/repo/.qwen/tmp/autofix-pr-abc-plan.json',
    '/repo/.qwen/tmp/nested/autofix-pr-123-plan.json',
    '/repo/foo.qwen/tmp/autofix-pr-123-plan.json',
    '/repo/src/autofix-pr-123-plan.json',
    'C:\\repo\\.qwen\\tmp\\autofix-pr-42-state.json',
  ])('does not exempt non-exchange path: %s', (candidate) => {
    expect(isPriorReadExemptOverwritePath(candidate)).toBe(false);
  });

  it.each([
    '.qwen/tmp/autofix-pr-123-plan.json',
    '.qwen/tmp/autofix-pr-123-brief.md',
    '.qwen/tmp/autofix-pr-123-instructions.txt',
  ])(
    'allows write_file to overwrite unread existing %s without prior read',
    async (relPath) => {
      const filePath = writeExisting(relPath, 'previous round content');
      const invocation = writeTool.build({
        file_path: filePath,
        content: 'next round content',
      });

      const confirmation = await invocation.getConfirmationDetails(abortSignal);
      expect(confirmation).toEqual(
        expect.objectContaining({
          type: 'edit',
          newContent: 'next round content',
        }),
      );

      const result = await invocation.execute(abortSignal);
      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('next round content');
    },
  );

  it('still requires prior read when overwriting state.json, gate.json, worktree source files, or ordinary source files', async () => {
    const protectedPaths = [
      '.qwen/tmp/autofix-pr-123-state.json',
      '.qwen/tmp/autofix-pr-123-gate.json',
      '.qwen/tmp/autofix-pr-123/src/app.ts',
      'src/app.ts',
    ];

    for (const relPath of protectedPaths) {
      const filePath = writeExisting(relPath, 'original content');
      const result = await writeTool
        .build({ file_path: filePath, content: 'overwritten' })
        .execute(abortSignal);

      expect(result.error?.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
      expect(fs.readFileSync(filePath, 'utf-8')).toBe('original content');
    }
  });

  it('keeps prior-read enforcement active for editing verb on exempt paths', async () => {
    const filePath = writeExisting(
      '.qwen/tmp/autofix-pr-123-plan.json',
      '{"replies":[]}',
    );
    const decision = await checkPriorRead(cache, filePath, 'editing');
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
    }
  });

  it('does not exempt a symlink disguised as an autofix-pr temp exchange file', async () => {
    const secretFile = writeExisting('src/secret.ts', 'const keep = true;');
    const linkPath = path.join(
      rootDir,
      '.qwen',
      'tmp',
      'autofix-pr-123-plan.json',
    );
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(secretFile, linkPath);

    const decision = await checkPriorRead(cache, linkPath, 'overwriting');
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
    }
  });

  it('does not exempt a file reached through a symlinked .qwen/tmp directory', async () => {
    const realSrcDir = path.join(rootDir, 'src');
    fs.mkdirSync(realSrcDir, { recursive: true });
    fs.writeFileSync(
      path.join(realSrcDir, 'autofix-pr-123-plan.json'),
      'real source',
      'utf-8',
    );
    const qwenDir = path.join(rootDir, '.qwen');
    fs.mkdirSync(qwenDir, { recursive: true });
    fs.symlinkSync(realSrcDir, path.join(qwenDir, 'tmp'));

    const aliasedPath = path.join(qwenDir, 'tmp', 'autofix-pr-123-plan.json');
    const decision = await checkPriorRead(cache, aliasedPath, 'overwriting');
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.type).toBe(ToolErrorType.EDIT_REQUIRES_PRIOR_READ);
    }
  });
});
