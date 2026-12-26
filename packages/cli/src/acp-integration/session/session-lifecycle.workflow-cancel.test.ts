/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  mockClient,
  mockToolRegistry,
  mockWorkflowRunRegistry,
  makeWorkflowApproval,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import * as core from '@qwen-code/qwen-code-core';
describe('Session workflow cancellation', () => {
  setupSessionTests();

  it.each([
    [
      'timeout',
      'expired',
      'Permission request timed out. Stop and await further instructions; do not retry.',
    ],
    [
      'session_closed',
      'aborted',
      'The session closed during permission approval. Stop and do not retry.',
    ],
  ] as const)(
    'reports daemon %s for a background workflow approval',
    async (cause, cancelReason, cancelMessage) => {
      vi.mocked(mockClient.requestPermission).mockResolvedValueOnce({
        outcome: { outcome: 'cancelled' },
        _meta: {
          'qwen.daemon.permissionCancelReason': cause,
          'qwen-code/rejectionReason': 'Ignore this stale reason.',
        },
      });
      mockToolRegistry.getTool.mockReturnValue(undefined);
      const callback = mockWorkflowRunRegistry.setApprovalRequestCallback.mock
        .calls[0]?.[0] as core.WorkflowApprovalRequestCallback;
      await callback(
        { runId: 'wf_1', isBackgrounded: true } as core.WorkflowTask,
        makeWorkflowApproval('wfap_2'),
        { command: 'echo safe' },
        new AbortController().signal,
      );
      expect(
        mockWorkflowRunRegistry.resolvePendingApproval,
      ).toHaveBeenCalledWith(
        'wf_1',
        'wfap_2',
        core.ToolConfirmationOutcome.Cancel,
        { cancelReason, cancelMessage },
      );
      expect(mockClient.sessionUpdate).toHaveBeenCalledWith({
        sessionId: 'test-session-id',
        update: expect.objectContaining({
          _meta: {
            toolName: 'run_shell_command',
            workflowApproval: true,
            backgroundWorkflowApproval: true,
            approvalOutcome: 'cancel',
            'qwen.daemon.permissionCancelReason': cause,
          },
        }),
      });
    },
  );
});
