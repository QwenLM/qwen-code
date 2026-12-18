/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import { EditTool } from './edit.js';
import { ToolErrorType } from './tool-error.js';

describe('EditTool FILE_NOT_FOUND hint', () => {
  let tempDir: string;
  let rootDir: string;
  let tool: EditTool;

  beforeEach(() => {
    vi.restoreAllMocks();
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-not-found-test-'));
    rootDir = path.join(tempDir, 'root');
    fs.mkdirSync(rootDir);
    const fileReadCache = new FileReadCache();
    const permissionManager = new PermissionManager({
      getPermissionsAllow: () => undefined,
      getPermissionsAsk: () => undefined,
      getPermissionsDeny: () => undefined,
      getProjectRoot: () => rootDir,
      getCwd: () => rootDir,
    });
    permissionManager.initialize();
    const mockConfig = {
      storage: {
        getProjectTempDir: () => path.join(tempDir, 'project-temp'),
        getProjectDir: () => path.join(tempDir, 'project'),
        getUserSkillsDirs: () => [path.join(tempDir, 'skills')],
        getWorkflowRunsDir: () => path.join(tempDir, 'workflow-runs'),
      },
      getPlansDir: () => path.join(tempDir, 'plans'),
      getPermissionManager: () => permissionManager,
      getLlmClient: vi.fn().mockReturnValue({ generateJson: vi.fn() }),
      getBaseLlmClient: vi.fn().mockReturnValue({ generateJson: vi.fn() }),
      getTargetDir: () => rootDir,
      getProjectRoot: () => rootDir,
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      setApprovalMode: vi.fn(),
      getWorkspaceContext: () => createMockWorkspaceContext(rootDir),
      getFileSystemService: () => new StandardFileSystemService(),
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
      getToolRegistry: () => ({}) as never,
      getDefaultFileEncoding: vi.fn().mockReturnValue('utf-8'),
      getFileReadCache: () => fileReadCache,
      getFileReadCacheDisabled: vi.fn().mockReturnValue(false),
      getFileHistoryService: () => ({ trackEdit: vi.fn() }),
      getCommitAttributionService: () => new CommitAttributionService(),
      isRecordArtifactEnabled: vi.fn().mockReturnValue(false),
    } as unknown as Config;
    tool = new EditTool(mockConfig);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('tells the model how to create a file when the file is missing', async () => {
    const result = await tool
      .build({
        file_path: path.join(rootDir, 'missing.txt'),
        old_string: 'any',
        new_string: 'new',
      })
      .execute(new AbortController().signal);

    expect(result.error?.type).toBe(ToolErrorType.FILE_NOT_FOUND);
    expect(result.error?.message).toContain(
      'Use an empty old_string to create a new file.',
    );
    expect(result.llmContent).toContain(
      'Use an empty old_string to create a new file.',
    );
  });
});
