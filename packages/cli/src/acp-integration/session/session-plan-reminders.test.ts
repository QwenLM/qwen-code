/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  createEmptyStream,
  mockChat,
  mockConfig,
  mockToolRegistry,
  session,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import type { Part } from '@google/genai';
import { ApprovalMode, ToolNames } from '@qwen-code/qwen-code-core';

describe('ACP plan reminders', () => {
  setupSessionTests();
  const captureFirstTurnMessage = () => {
    const capture: { parts: Array<{ text?: string }> } = { parts: [] };
    (mockChat.sendMessageStream as ReturnType<typeof vi.fn>) = vi
      .fn()
      .mockImplementation(async (_model, req) => {
        capture.parts = (req.message ?? []).map((part: Part | string) =>
          typeof part === 'string' ? { text: part } : part,
        );
        return createEmptyStream();
      });
    return capture;
  };

  it('uses the Todo-capture reminder variant when both plan gates are on', async () => {
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
    (
      mockConfig.isSessionWorkflowTodoContextActive as ReturnType<typeof vi.fn>
    ).mockReturnValue(true);
    (mockConfig.isTodoWriteEnabled as ReturnType<typeof vi.fn>).mockReturnValue(
      true,
    );
    mockToolRegistry.getAllToolNames = vi
      .fn()
      .mockReturnValue([ToolNames.TODO_WRITE]);
    const capture = captureFirstTurnMessage();

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'research this' }],
    });

    const reminderPart = capture.parts.find(
      (p) => p.text && p.text.includes('Plan mode is active'),
    );
    expect(reminderPart).toBeTruthy();
    expect(reminderPart!.text).toContain(
      'Before converging, capture the plan as a structured Todo list',
    );
  });

  it('keeps the Todo sentence out when todo_write is not registered', async () => {
    // The opt-in flag stays on, but a core-tools allowlist or deny rule
    // removed the tool from the registry: the reminder must not name a
    // tool the model cannot invoke.
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
    (
      mockConfig.isSessionWorkflowTodoContextActive as ReturnType<typeof vi.fn>
    ).mockReturnValue(true);
    (mockConfig.isTodoWriteEnabled as ReturnType<typeof vi.fn>).mockReturnValue(
      true,
    );
    mockToolRegistry.getAllToolNames = vi.fn().mockReturnValue([]);
    const capture = captureFirstTurnMessage();

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'research this' }],
    });

    const reminderPart = capture.parts.find(
      (p) => p.text && p.text.includes('Plan mode is active'),
    );
    expect(reminderPart).toBeTruthy();
    expect(reminderPart!.text).not.toContain('todo_write');
  });

  it('keeps the Todo sentence out when todo_write is disabled', async () => {
    // The tool stays registered and the workflow context stays active:
    // the opt-in flag is the only suppressor, so this test fails if the
    // flag guard is deleted and the gate reduces to the registry check.
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.PLAN);
    (
      mockConfig.isSessionWorkflowTodoContextActive as ReturnType<typeof vi.fn>
    ).mockReturnValue(true);
    mockToolRegistry.getAllToolNames = vi
      .fn()
      .mockReturnValue([ToolNames.TODO_WRITE]);
    const capture = captureFirstTurnMessage();

    await session.prompt({
      sessionId: 'test-session-id',
      prompt: [{ type: 'text', text: 'research this' }],
    });

    const reminderPart = capture.parts.find(
      (p) => p.text && p.text.includes('Plan mode is active'),
    );
    expect(reminderPart).toBeTruthy();
    expect(reminderPart!.text).not.toContain('todo_write');
  });
});
