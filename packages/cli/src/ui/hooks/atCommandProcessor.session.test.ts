/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Mock } from 'vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockReadSessionReferenceSource = vi.fn();
const mockFindSessionsByTitle = vi.fn();
const mockReadSessionReferencePage = vi.fn();

import { handleAtCommand } from './atCommandProcessor.js';
import { ToolCallStatus } from '../types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { FileDiscoveryService } from '@qwen-code/qwen-code-core/services/fileDiscoveryService.js';
import { StandardFileSystemService } from '@qwen-code/qwen-code-core/services/fileSystemService.js';
import { COMMON_IGNORE_PATTERNS } from '@qwen-code/qwen-code-core/utils/ignorePatterns.js';
import * as os from 'node:os';
import type { UseHistoryManagerReturn } from './useHistoryManager.js';
import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';

const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

describe('handleAtCommand @session:', () => {
  let testRootDir: string;
  let mockConfig: Config;
  const mockAddItem: Mock<UseHistoryManagerReturn['addItem']> = vi.fn();
  const mockOnDebugMessage: Mock<(message: string) => void> = vi.fn();
  let abortController: AbortController;

  beforeEach(async () => {
    vi.resetAllMocks();
    mockReadSessionReferenceSource.mockResolvedValue({ sourceType: 'default' });
    testRootDir = await fsPromises.mkdtemp(
      path.join(os.tmpdir(), 'at-session-test-'),
    );
    abortController = new AbortController();
    mockConfig = {
      getTargetDir: () => testRootDir,
      getProjectRoot: () => testRootDir,
      getSessionId: () => 'current-session',
      isTrustedFolder: () => true,
      getSessionService: () => ({
        readSessionReferenceSource: mockReadSessionReferenceSource,
        findSessionsByTitle: mockFindSessionsByTitle,
        readSessionReferencePage: mockReadSessionReferencePage,
      }),
      isSandboxed: () => false,
      getFileService: () => new FileDiscoveryService(testRootDir),
      getFileFilteringOptions: () => ({
        respectGitIgnore: true,
        respectQwenIgnore: true,
      }),
      getFileSystemService: () => new StandardFileSystemService(),
      getEnableRecursiveFileSearch: vi.fn(() => true),
      getWorkspaceContext: () => ({
        isPathWithinWorkspace: () => true,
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

  it('sends only the session ID and read instructions for a valid mention', async () => {
    const result = await handleAtCommand({
      query: `see @session:${UUID} please`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 1,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    const joined = JSON.stringify(result.processedQuery);
    expect(joined).toContain('<qwen:session-references>');
    expect(joined).toContain('Use read_session');
    expect(joined).toContain('session_id');
    expect(mockReadSessionReferencePage).not.toHaveBeenCalled();
    // @session: token kept verbatim in the prompt text
    expect(joined).toContain(`@session:${UUID}`);
    // a display card is emitted
    expect(
      result.toolDisplays?.some((d) => d.name === 'Referenced Session'),
    ).toBe(true);
  });

  it('resolves a title to a single session', async () => {
    mockFindSessionsByTitle.mockResolvedValue([{ sessionId: UUID }]);
    const result = await handleAtCommand({
      // spaces in a title must be escaped, exactly like file paths
      query: '@session:My\\ Chat',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 2,
      signal: abortController.signal,
    });
    expect(mockFindSessionsByTitle).toHaveBeenCalledWith('My Chat', {
      signal: abortController.signal,
    });
    expect(mockReadSessionReferenceSource).toHaveBeenCalledWith(
      UUID,
      abortController.signal,
    );
    expect(JSON.stringify(result.processedQuery)).toContain(UUID);
    expect(mockReadSessionReferencePage).not.toHaveBeenCalled();
  });

  it('keeps session mentions literal when the input came from automation', async () => {
    const query = '@session:' + UUID;
    const result = await handleAtCommand({
      query,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 2,
      signal: abortController.signal,
      skipSessionReferences: true,
    });
    expect(result.shouldProceed).toBe(true);
    expect(result.processedQuery).toEqual([{ text: query }]);
    expect(mockReadSessionReferenceSource).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'preserves a literal escaped shell special after parsing',
    async () => {
      mockFindSessionsByTitle.mockResolvedValue([{ sessionId: UUID }]);

      await handleAtCommand({
        query: '@session:a\\\\&b',
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 3,
        signal: abortController.signal,
      });

      expect(mockFindSessionsByTitle).toHaveBeenCalledWith('a\\&b', {
        signal: abortController.signal,
      });
    },
  );

  it('normalizes escaped Windows session titles in prompt text', async () => {
    const platformSpy = vi
      .spyOn(process, 'platform', 'get')
      .mockReturnValue('win32');
    mockFindSessionsByTitle.mockResolvedValue([{ sessionId: UUID }]);

    try {
      const result = await handleAtCommand({
        query: '@session:a\\&b',
        config: mockConfig,
        addItem: mockAddItem,
        onDebugMessage: mockOnDebugMessage,
        messageId: 4,
        signal: abortController.signal,
      });

      const firstPart = Array.isArray(result.processedQuery)
        ? result.processedQuery[0]
        : undefined;
      expect(firstPart).toEqual({ text: '@session:a&b' });
      expect(mockFindSessionsByTitle).toHaveBeenCalledWith('a&b', {
        signal: abortController.signal,
      });
    } finally {
      platformSpy.mockRestore();
    }
  });

  it('falls back to literal text with an error card when not found', async () => {
    mockReadSessionReferenceSource.mockResolvedValue(undefined);
    const result = await handleAtCommand({
      query: `look @session:${UUID}`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 3,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    const joined = JSON.stringify(result.processedQuery);
    // literal token retained
    expect(joined).toContain(`@session:${UUID}`);
    // an error card explains the miss
    expect(
      result.toolDisplays?.some(
        (d) =>
          d.name === 'Referenced Session' && d.status === ToolCallStatus.Error,
      ),
    ).toBe(true);
  });

  it('reports an ambiguous title without guessing', async () => {
    mockFindSessionsByTitle.mockResolvedValue([
      { sessionId: UUID },
      { sessionId: '3480a907-559c-406d-9854-e5ac15b97667' },
    ]);
    const result = await handleAtCommand({
      query: '@session:Ambiguous',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 4,
      signal: abortController.signal,
    });
    expect(mockReadSessionReferencePage).not.toHaveBeenCalled();
    expect(result.shouldProceed).toBe(true);
    expect(JSON.stringify(result.processedQuery)).toContain(
      '@session:Ambiguous',
    );
    const card = result.toolDisplays?.find(
      (d) => d.name === 'Referenced Session',
    );
    expect(card).toBeDefined();
    expect(card!.resultDisplay).toContain('ambiguous');
  });

  it('survives a filesystem error during title lookup', async () => {
    mockFindSessionsByTitle.mockRejectedValue(
      Object.assign(new Error('EACCES'), { code: 'EACCES' }),
    );
    const result = await handleAtCommand({
      query: '@session:Some\\ Title',
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 5,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    const joined = JSON.stringify(result.processedQuery);
    expect(joined).toContain('@session:Some Title');
    const card = result.toolDisplays?.find(
      (d) => d.name === 'Referenced Session',
    );
    expect(card).toBeDefined();
    expect(card!.resultDisplay).toContain('unavailable');
    expect(mockReadSessionReferenceSource).not.toHaveBeenCalled();
  });

  it('survives a metadata read error during session resolution', async () => {
    mockReadSessionReferenceSource.mockRejectedValue(
      Object.assign(new Error('corrupted JSONL'), { code: 'EIO' }),
    );
    const result = await handleAtCommand({
      query: `see @session:${UUID} please`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 6,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    const joined = JSON.stringify(result.processedQuery);
    expect(joined).toContain(`@session:${UUID}`);
    const card = result.toolDisplays?.find(
      (d) => d.name === 'Referenced Session',
    );
    expect(card).toBeDefined();
    expect(card!.resultDisplay).toContain('unavailable');
  });

  it('deduplicates cross-form refs (UUID + title) resolving to the same session', async () => {
    mockFindSessionsByTitle.mockResolvedValue([{ sessionId: UUID }]);
    const result = await handleAtCommand({
      query: `compare @session:${UUID} with @session:My\\ Chat`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 8,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    expect(mockReadSessionReferenceSource).toHaveBeenCalledTimes(1);
    const cards = result.toolDisplays?.filter(
      (d) => d.name === 'Referenced Session',
    );
    expect(cards).toHaveLength(1);
  });

  it('deduplicates identical session mentions', async () => {
    const result = await handleAtCommand({
      query: `compare @session:${UUID} with @session:${UUID}`,
      config: mockConfig,
      addItem: mockAddItem,
      onDebugMessage: mockOnDebugMessage,
      messageId: 7,
      signal: abortController.signal,
    });
    expect(result.shouldProceed).toBe(true);
    expect(mockReadSessionReferenceSource).toHaveBeenCalledTimes(1);
    const cards = result.toolDisplays?.filter(
      (d) => d.name === 'Referenced Session',
    );
    expect(cards).toHaveLength(1);
  });
});
