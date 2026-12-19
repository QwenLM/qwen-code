/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

const mockGenerateJson = vi.hoisted(() => vi.fn());
const initialPlatform = process.platform;
const mockPlatform = vi.hoisted(() => ({ value: process.platform }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const platform = () => mockPlatform.value;
  return {
    ...actual,
    default: { ...actual, platform },
    platform,
  };
});

vi.mock('../utils/editor.js', () => ({
  openDiff: vi.fn(),
}));

vi.mock('../telemetry/loggers.js', () => ({
  logFileOperation: vi.fn(),
}));

import type { Mock } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import type { EditToolParams } from './edit.js';
import { EditTool } from './edit.js';
import type { FileDiff } from './tools.js';
import { ToolErrorType } from './tool-error.js';

const readText = (filePath: string) => fs.readFileSync(filePath, 'utf8');

const edit = (
  file_path: string,
  old_string = 'old',
  new_string = 'new',
  extra: Partial<EditToolParams> = {},
): EditToolParams => ({ file_path, old_string, new_string, ...extra });

describe('EditTool line endings', () => {
  let tool: EditTool;
  let tempDir: string;
  let rootDir: string;
  let mockConfig: Config;
  let llmClient: any;
  let baseLlmClient: any;
  let fileReadCache: FileReadCache;
  let mockFileHistoryService: { trackEdit: ReturnType<typeof vi.fn> };
  let commitAttributionService: CommitAttributionService;
  let fsService: StandardFileSystemService;

  beforeEach(() => {
    vi.restoreAllMocks();
    mockPlatform.value = initialPlatform;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-line-endings-test-'));
    rootDir = path.join(tempDir, 'root');
    fs.mkdirSync(rootDir);
    fileReadCache = new FileReadCache();
    mockFileHistoryService = { trackEdit: vi.fn() };
    commitAttributionService = new CommitAttributionService();
    fsService = new StandardFileSystemService();
    llmClient = { generateJson: mockGenerateJson };
    baseLlmClient = { generateJson: vi.fn() };

    const permissionManager = new PermissionManager({
      getPermissionsAllow: () => undefined,
      getPermissionsAsk: () => undefined,
      getPermissionsDeny: () => undefined,
      getProjectRoot: () => rootDir,
      getCwd: () => rootDir,
    });
    permissionManager.initialize();
    mockConfig = {
      storage: {
        getProjectTempDir: () => path.join(tempDir, 'project-temp'),
        getProjectDir: () => path.join(tempDir, 'project'),
        getUserSkillsDirs: () => [path.join(tempDir, 'skills')],
        getWorkflowRunsDir: () => path.join(tempDir, 'workflow-runs'),
      },
      getPlansDir: () => path.join(tempDir, 'plans'),
      getPermissionManager: () => permissionManager,
      getLlmClient: vi.fn().mockReturnValue(llmClient),
      getBaseLlmClient: vi.fn().mockReturnValue(baseLlmClient),
      getTargetDir: () => rootDir,
      getProjectRoot: () => rootDir,
      getApprovalMode: vi.fn(),
      setApprovalMode: vi.fn(),
      getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
      getFileSystemService: () => fsService,
      getIdeMode: () => false,
      getApiKey: () => 'test-api-key',
      getModel: () => 'test-model',
      getSandbox: () => false,
      getDebugMode: () => false,
      getQuestion: () => undefined,
      getFullContext: () => false,
      getToolDiscoveryCommand: () => undefined,
      getToolCallCommand: () => undefined,
      getMcpServerCommand: () => undefined,
      getMcpServers: () => undefined,
      getUserAgent: () => 'test-agent',
      getUserMemory: () => '',
      setUserMemory: vi.fn(),
      getMemoryFileCount: () => 0,
      setMemoryFileCount: vi.fn(),
      getToolRegistry: () => ({}) as any,
      getDefaultFileEncoding: vi.fn().mockReturnValue('utf-8'),
      getFileReadCache: () => fileReadCache,
      getFileReadCacheDisabled: vi.fn().mockReturnValue(false),
      getFileHistoryService: () => mockFileHistoryService,
      getCommitAttributionService: () => commitAttributionService,
      isRecordArtifactEnabled: vi.fn().mockReturnValue(false),
    } as unknown as Config;

    (mockConfig.getApprovalMode as Mock).mockClear();
    (mockConfig.getApprovalMode as Mock).mockReturnValue(ApprovalMode.DEFAULT);
    tool = new EditTool(mockConfig);
  });

  afterEach(() => {
    mockPlatform.value = initialPlatform;
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function seedPriorRead(filePath: string, full = true, cacheable = true) {
    const stats = fs.statSync(filePath);
    fileReadCache.recordRead(filePath, stats, { full, cacheable });
    return stats;
  }

  function seedFile(filePath: string, content: string) {
    fs.writeFileSync(filePath, content, 'utf8');
    seedPriorRead(filePath);
  }

  const run = (params: EditToolParams) =>
    tool.build(params).execute(new AbortController().signal);
  const confirm = (params: EditToolParams) =>
    tool.build(params).getConfirmationDetails(new AbortController().signal);

  describe('execute', () => {
    const testFile = 'execute_me.txt';
    let filePath: string;

    beforeEach(() => {
      filePath = path.join(rootDir, testFile);
    });

    it('blocks a secret formed by the line-ending-preserving write result', async () => {
      fs.mkdirSync(path.join(rootDir, '.git'));
      const teamFile = () =>
        path.join(rootDir, '.qwen', 'team-memory', 'feedback', 'x.md');
      (mockConfig.getFileReadCacheDisabled as Mock).mockReturnValue(true);
      const githubPrefix = ['gh', 'p_'].join('');
      const original = `old${'a'.repeat(36)}\r\nkeep`;
      const file = teamFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, original, 'utf8');

      const result = await run(edit(file, 'old', githubPrefix));

      expect(result.error?.type).toBe(ToolErrorType.INVALID_TOOL_PARAMS);
      expect(JSON.stringify(result)).toMatch(
        /shared with all repository collaborators/i,
      );
      expect(readText(file)).toBe(original);
    });

    it('records and displays the literal bytes written for a trailing bare CR', async () => {
      const original = 'const a = 1;\r\nconst b = 2;\r\n';
      seedFile(filePath, original);
      const recordEdit = vi.spyOn(commitAttributionService, 'recordEdit');

      const params = edit(filePath, 'const a', 'A\r');
      const confirmation = await confirm(params);
      const result = await run(params);

      expect(result.error).toBeUndefined();
      const written = readText(filePath);
      expect(written).toBe('A\r = 1;\r\nconst b = 2;\r\n');
      expect(recordEdit).toHaveBeenCalledTimes(1);
      const preview = written.replace(/\r\n/g, '\n');
      expect(recordEdit.mock.calls[0][2]).toBe(preview);
      expect.soft(confirmation).toMatchObject({
        newContent: preview,
        fileDiff: expect.stringContaining('+A\r = 1;'),
      });
      const display = result.returnDisplay as FileDiff;
      expect.soft(display.newContent).toBe(preview);
      expect.soft(display.fileDiff).toContain('+A\r = 1;');
      expect.soft(display.diffStat).toMatchObject({
        user_added_lines: 0,
        user_removed_lines: 0,
        user_added_chars: 0,
        user_removed_chars: 0,
      });
    });

    it('shows a newline-only change in the confirmation and result diff', async () => {
      const original = 'a\nb\n';
      const updated = 'a\r\nb\n';
      fs.writeFileSync(filePath, original, 'utf8');
      seedPriorRead(filePath);
      const invocation = tool.build({
        file_path: filePath,
        old_string: 'a\nb',
        new_string: 'a\r\nb',
      });
      const signal = new AbortController().signal;

      const confirmation = await invocation.getConfirmationDetails(signal);
      const result = await invocation.execute(signal);

      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe(updated);
      const proposed = expect.objectContaining({
        fileDiff: expect.stringContaining('+a\r'),
        originalContent: original,
        newContent: updated,
      });
      expect.soft(confirmation).toEqual(proposed);
      expect.soft(result.returnDisplay).toEqual(proposed);
    });

    it('keeps untouched line endings when the file mixes CRLF and LF', async () => {
      fs.writeFileSync(filePath, 'one\ntwo\nthree\r\nfour\n', 'utf8');
      seedPriorRead(filePath);
      const params: EditToolParams = {
        file_path: filePath,
        old_string: 'two',
        new_string: 'TWO',
      };

      const invocation = tool.build(params);
      await invocation.execute(new AbortController().signal);

      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'one\nTWO\nthree\r\nfour\n',
      );
    });

    it('keeps the prior CRLF write behavior when inline modification replaces the whole file', async () => {
      const original = 'a\r\nb\r\nc\n';
      fs.writeFileSync(filePath, original, 'utf8');
      seedPriorRead(filePath);
      const params: EditToolParams = {
        file_path: filePath,
        old_string: 'b',
        new_string: 'B',
      };
      const invocation = tool.build(params);
      const signal = new AbortController().signal;
      const confirmation = await invocation.getConfirmationDetails(signal);
      if (confirmation.type !== 'edit') {
        throw new Error(`Expected edit confirmation, got ${confirmation.type}`);
      }

      const updatedParams = tool
        .getModifyContext(signal)
        .createUpdatedParams(
          confirmation.originalContent ?? '',
          'a\nb\nc\nX\n',
          params,
        );
      const result = await tool.build(updatedParams).execute(signal);

      expect(result.llmContent).toMatch(/Showing lines/);
      expect(fs.readFileSync(filePath, 'utf8')).toBe('a\r\nb\r\nc\r\nX\r\n');
    });

    it('gives an inserted line the line ending of the replaced text', async () => {
      fs.writeFileSync(filePath, 'one\r\ntwo\r\nthree\r\n', 'utf8');
      seedPriorRead(filePath);
      const params: EditToolParams = {
        file_path: filePath,
        old_string: 'two',
        new_string: 'TWO\nTWO_POINT_FIVE',
      };

      const invocation = tool.build(params);
      await invocation.execute(new AbortController().signal);

      expect(fs.readFileSync(filePath, 'utf8')).toBe(
        'one\r\nTWO\r\nTWO_POINT_FIVE\r\nthree\r\n',
      );
    });

    it('preserves a bare CR in a non-final new-string segment on disk', async () => {
      seedFile(filePath, 'one\r\ntwo\r\nthree\r\n');
      seedPriorRead(filePath);

      const result = await run(edit(filePath, 'two', 'X\r\r\nY'));

      expect(result.error).toBeUndefined();
      expect(readText(filePath)).toBe('one\r\nX\r\r\nY\r\nthree\r\n');
    });

    it('preserves a bare CR at the start of a matched span', async () => {
      const original = 'a\r\nb\rc\nd\n';
      fs.writeFileSync(filePath, original, 'utf8');
      seedPriorRead(filePath);
      const params: EditToolParams = {
        file_path: filePath,
        old_string: '\rc',
        new_string: '\rC\nD',
      };

      const result = await tool
        .build(params)
        .execute(new AbortController().signal);

      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(filePath, 'utf8')).toBe('a\r\nb\rC\nD\nd\n');
    });

    it('keeps mixed .bat line endings when an edit writes on Windows', async () => {
      mockPlatform.value = 'win32';
      const batPath = path.join(rootDir, 'scripts', 'build.bat');
      fs.mkdirSync(path.dirname(batPath), { recursive: true });
      seedFile(batPath, 'one\r\ntwo\nthree\r\n');

      const result = await run(edit(batPath, 'two', 'TWO'));

      expect(result.error).toBeUndefined();
      expect(fs.readFileSync(batPath, 'utf8')).toBe('one\r\nTWO\nthree\r\n');
    });

    describe('an edit whose bytes are unchanged', () => {
      it('reports no change instead of rewriting identical bytes', async () => {
        const original = 'A\r\nB\r\n';
        fs.writeFileSync(filePath, original, 'utf8');
        seedPriorRead(filePath);
        const writeSpy = vi.spyOn(fsService, 'writeTextFile');
        const params: EditToolParams = {
          file_path: filePath,
          old_string: 'A\nB',
          new_string: 'A\r\nB',
        };

        const result = await tool
          .build(params)
          .execute(new AbortController().signal);

        expect(result.error?.type).toBe(ToolErrorType.EDIT_NO_CHANGE);
        expect(writeSpy).not.toHaveBeenCalled();
        expect(mockFileHistoryService.trackEdit).not.toHaveBeenCalled();
        expect(fs.readFileSync(filePath, 'utf8')).toBe(original);
      });

      it('still applies a real byte change inside a mixed span', async () => {
        fs.writeFileSync(filePath, 'a\nb\r\nc\nd\r\n', 'utf8');
        seedPriorRead(filePath);
        const params: EditToolParams = {
          file_path: filePath,
          old_string: 'a\nb',
          new_string: 'a\nB',
        };

        const result = await tool
          .build(params)
          .execute(new AbortController().signal);

        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(filePath, 'utf8')).toBe('a\r\nB\r\nc\nd\r\n');
      });

      it('still applies a real byte change outside a mixed span', async () => {
        fs.writeFileSync(filePath, 'one\ntwo\r\nthree\n', 'utf8');
        seedPriorRead(filePath);
        const params: EditToolParams = {
          file_path: filePath,
          old_string: 'two',
          new_string: 'TWO',
        };

        const result = await tool
          .build(params)
          .execute(new AbortController().signal);

        expect(result.error).toBeUndefined();
        expect(fs.readFileSync(filePath, 'utf8')).toBe('one\nTWO\r\nthree\n');
      });
    });
  });
});
