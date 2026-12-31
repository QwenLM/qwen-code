/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import * as core from '@qwen-code/qwen-code-core';
import {
  createStreamWithChunks,
  mockChat,
  mockClient,
  mockConfig,
  mockToolRegistry,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session prompt approval mode session/request_permission', () => {
  setupSessionTests();

  function mockWriteFileTool(execute: ReturnType<typeof vi.fn>) {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    return {
      name: core.ToolNames.WRITE_FILE,
      kind: core.Kind.Edit,
      build: vi.fn().mockReturnValue({
        params: { file_path: 'notes.txt', content: 'hi' },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'edit',
          title: 'Create notes.txt',
          fileName: 'notes.txt',
          filePath: 'notes.txt',
          fileDiff: '+hi',
          originalContent: '',
          newContent: 'hi',
          onConfirm,
        }),
        getDescription: vi.fn().mockReturnValue('Write notes.txt'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute,
      }),
    };
  }

  function mockShellTool(execute: ReturnType<typeof vi.fn>) {
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    return {
      name: core.ToolNames.SHELL,
      kind: core.Kind.Execute,
      build: vi.fn().mockReturnValue({
        params: { command: 'rm notes.txt' },
        getDefaultPermission: vi.fn().mockResolvedValue('ask'),
        getConfirmationDetails: vi.fn().mockResolvedValue({
          type: 'exec',
          title: 'Run rm',
          command: 'rm notes.txt',
          rootCommand: 'rm',
          onConfirm,
        }),
        getDescription: vi.fn().mockReturnValue('rm notes.txt'),
        toolLocations: vi.fn().mockReturnValue([]),
        execute,
      }),
    };
  }

  function promptWithToolCall(name: string, args: Record<string, unknown>) {
    mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);
    mockConfig.getDisableAllHooks = vi.fn().mockReturnValue(true);
    mockChat.sendMessageStream = vi.fn().mockResolvedValue(
      createStreamWithChunks([
        {
          type: core.StreamEventType.CHUNK,
          value: {
            functionCalls: [{ id: 'call-1', name, args }],
          },
        },
      ]),
    );
    return session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'do the tool' }],
    });
  }

  it('requests ACP permission for write_file in default mode before executing', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'wrote',
      returnDisplay: 'wrote',
    });
    mockToolRegistry.getTool.mockReturnValue(mockWriteFileTool(execute));
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.DEFAULT);

    let resolvePermission!: (value: {
      outcome: { outcome: 'selected'; optionId: string };
    }) => void;
    vi.mocked(mockClient.requestPermission).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePermission = resolve;
        }),
    );

    const prompt = promptWithToolCall(core.ToolNames.WRITE_FILE, {
      file_path: 'notes.txt',
      content: 'hi',
    });
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    });
    expect(execute).not.toHaveBeenCalled();

    resolvePermission({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await prompt;

    expect(execute).toHaveBeenCalledOnce();
  });

  it('requests ACP permission for shell in auto-edit mode before executing', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'ok',
      returnDisplay: 'ok',
    });
    mockToolRegistry.getTool.mockReturnValue(mockShellTool(execute));
    mockConfig.getApprovalMode = vi
      .fn()
      .mockReturnValue(ApprovalMode.AUTO_EDIT);

    let resolvePermission!: (value: {
      outcome: { outcome: 'selected'; optionId: string };
    }) => void;
    vi.mocked(mockClient.requestPermission).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePermission = resolve;
        }),
    );

    const prompt = promptWithToolCall(core.ToolNames.SHELL, {
      command: 'rm notes.txt',
    });
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    });
    expect(execute).not.toHaveBeenCalled();

    resolvePermission({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await prompt;

    expect(execute).toHaveBeenCalledOnce();
  });

  it('does not request ACP permission for write_file in yolo mode', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'wrote',
      returnDisplay: 'wrote',
    });
    mockToolRegistry.getTool.mockReturnValue(mockWriteFileTool(execute));
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);

    await promptWithToolCall(core.ToolNames.WRITE_FILE, {
      file_path: 'notes.txt',
      content: 'hi',
    });

    expect(mockClient.requestPermission).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('records an explicit choice only after setMode applies', async () => {
    let chosen = false;
    mockConfig.setApprovalMode = vi.fn();
    mockConfig.markApprovalModeExplicitlyChosen = vi.fn(() => {
      chosen = true;
    });
    mockConfig.isApprovalModeExplicitlyChosen = vi.fn(() => chosen);

    await session.setMode({
      sessionId: 'test-session-id',
      modeId: 'default',
    });

    expect(mockConfig.setApprovalMode).toHaveBeenCalled();
    expect(mockConfig.isApprovalModeExplicitlyChosen()).toBe(true);
  });

  it('does not record a choice when setMode is rejected', async () => {
    let chosen = false;
    mockConfig.setApprovalMode = vi.fn(() => {
      const error = new Error('untrusted');
      error.name = 'TrustGateError';
      throw error;
    });
    mockConfig.markApprovalModeExplicitlyChosen = vi.fn(() => {
      chosen = true;
    });

    await expect(
      session.setMode({
        sessionId: 'test-session-id',
        modeId: 'auto',
      }),
    ).rejects.toThrow('untrusted');
    expect(chosen).toBe(false);
  });

  it('honors session/set_mode default after a yolo session and waits for permission', async () => {
    let mode = ApprovalMode.YOLO;
    mockConfig.getApprovalMode = vi.fn(() => mode);
    mockConfig.setApprovalMode = vi.fn((next: ApprovalMode) => {
      mode = next;
    });
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'wrote',
      returnDisplay: 'wrote',
    });
    mockToolRegistry.getTool.mockReturnValue(mockWriteFileTool(execute));

    await session.setMode({
      sessionId: 'test-session-id',
      modeId: 'default',
    });
    expect(mode).toBe(ApprovalMode.DEFAULT);

    let resolvePermission!: (value: {
      outcome: { outcome: 'selected'; optionId: string };
    }) => void;
    vi.mocked(mockClient.requestPermission).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePermission = resolve;
        }),
    );

    const prompt = promptWithToolCall(core.ToolNames.WRITE_FILE, {
      file_path: 'notes.txt',
      content: 'hi',
    });
    await vi.waitFor(() => {
      expect(mockClient.requestPermission).toHaveBeenCalledOnce();
    });
    expect(execute).not.toHaveBeenCalled();

    resolvePermission({
      outcome: { outcome: 'selected', optionId: 'proceed_once' },
    });
    await prompt;

    expect(execute).toHaveBeenCalledOnce();
  });
});
