/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import {
  mockClient,
  mockConfig,
  session,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session scheduled-task approval mode', () => {
  setupSessionTests();

  it.each([
    {
      name: 'no pin',
      settingsApprovalMode: undefined,
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: false,
      explicitlyChosen: false,
      expected: 'auto',
    },
    {
      name: 'reload-converged default with no operator choice',
      settingsApprovalMode: undefined,
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: false,
      explicitlyChosen: false,
      // A reload transition bumps the revision; it must not read as an
      // explicit operator choice (R1-5).
      revision: 1,
      expected: 'auto',
    },
    {
      name: 'plan pin',
      settingsApprovalMode: 'plan',
      effectiveMode: ApprovalMode.PLAN,
      restricted: false,
      explicitlyChosen: false,
      expected: 'plan',
    },
    {
      name: 'default pin',
      settingsApprovalMode: 'default',
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: false,
      explicitlyChosen: false,
      expected: 'default',
    },
    {
      name: 'plan pin despite live yolo',
      settingsApprovalMode: 'plan',
      effectiveMode: ApprovalMode.YOLO,
      restricted: false,
      explicitlyChosen: true,
      expected: 'plan',
    },
    {
      name: 'explicit set_mode default',
      settingsApprovalMode: undefined,
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: false,
      explicitlyChosen: true,
      expected: 'default',
    },
    {
      name: 'restricted',
      settingsApprovalMode: 'plan',
      effectiveMode: ApprovalMode.DEFAULT,
      restricted: true,
      explicitlyChosen: false,
      expected: 'default',
    },
  ])(
    'dispatches a per-run scheduled task with $name → $expected',
    async ({
      settingsApprovalMode,
      effectiveMode,
      restricted,
      explicitlyChosen,
      revision,
      expected,
    }: {
      settingsApprovalMode: string | undefined;
      effectiveMode: ApprovalMode;
      restricted: boolean;
      explicitlyChosen: boolean;
      revision?: number;
      expected: string;
    }) => {
      const workspace = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-scheduled-approval-'),
      );
      fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
      if (settingsApprovalMode !== undefined) {
        fs.writeFileSync(
          path.join(workspace, '.qwen', 'settings.json'),
          JSON.stringify({ tools: { approvalMode: settingsApprovalMode } }),
        );
      }
      vi.stubEnv('QWEN_HOME', path.join(workspace, 'home'));
      mockConfig.getTargetDir = vi.fn().mockReturnValue(workspace);
      const annotateRunSession = vi.fn().mockResolvedValue(undefined);
      const scheduler = {
        hasPendingWork: true,
        enableDurable: vi.fn().mockResolvedValue(undefined),
        start: vi.fn(
          (
            callback: (job: {
              id: string;
              prompt: string;
              cronExpr: string;
              lastFiredAt: number;
              sessionMode: 'per_run';
            }) => void,
          ) => {
            callback({
              id: 'task-1',
              prompt: 'review the next PR',
              cronExpr: '0 * * * *',
              lastFiredAt: 123,
              sessionMode: 'per_run',
            });
          },
        ),
        stop: vi.fn(),
        annotateRunSession,
        getExitSummary: vi.fn().mockReturnValue(undefined),
      };
      mockConfig.isCronEnabled = vi.fn().mockReturnValue(true);
      mockConfig.getCronScheduler = vi.fn().mockReturnValue(scheduler);
      mockConfig.getApprovalMode = vi.fn().mockReturnValue(effectiveMode);
      mockConfig.isApprovalModeExplicitlyChosen = vi
        .fn()
        .mockReturnValue(explicitlyChosen);
      mockConfig.getApprovalModeRevision = vi
        .fn()
        .mockReturnValue(revision ?? 0);
      mockConfig.isSafeMode = vi.fn().mockReturnValue(restricted);
      mockConfig.getBareMode = vi.fn().mockReturnValue(false);
      vi.mocked(mockClient.extMethod).mockResolvedValueOnce({
        sessionId: 'child-session',
      });

      try {
        session.startCronScheduler();

        await vi.waitFor(() => {
          expect(mockClient.extMethod).toHaveBeenCalledWith(
            SERVE_CONTROL_EXT_METHODS.createSubSession,
            expect.objectContaining({
              approvalMode: expected,
              callerSessionId: 'test-session-id',
            }),
          );
        });
      } finally {
        fs.rmSync(workspace, { recursive: true, force: true });
      }
    },
  );
});
