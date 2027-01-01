/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  mockClient,
  mockConfig,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session sub-session spawner approval mode', () => {
  setupSessionTests();

  it('keeps the caller mode for a same-workspace child even when the workspace pin changes', async () => {
    // A model-facing child has a host attached, so it keeps the caller's
    // live mode. Elevating an implicit DEFAULT to the pin or to AUTO makes
    // a later follow-up from that caller fail approval_mode_incompatible.
    const workspace = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-session-approval-pin-'),
    );
    const writePin = (mode: string) => {
      const dir = path.join(workspace, '.qwen');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'settings.json'),
        JSON.stringify({ tools: { approvalMode: mode } }),
      );
    };
    writePin('yolo');
    vi.stubEnv('QWEN_HOME', path.join(workspace, 'home'));
    mockConfig.getTargetDir = vi.fn().mockReturnValue(workspace);
    const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock.calls[0]?.[0];
    expect(spawn).toBeTypeOf('function');
    vi.mocked(mockClient.extMethod).mockResolvedValue({
      sessionId: 'child-pin',
    });
    try {
      await spawn?.({
        prompt: 'delegate under the pin',
        completion: 'first-turn',
      });
      expect(mockClient.extMethod).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        expect.objectContaining({ approvalMode: 'default' }),
      );

      writePin('plan');
      await spawn?.({
        prompt: 'delegate after the pin changes',
        completion: 'first-turn',
      });
      expect(mockClient.extMethod).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        expect.objectContaining({ approvalMode: 'default' }),
      );
    } finally {
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('forwards the caller live YOLO mode on a same-workspace spawn', async () => {
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock.calls[0]?.[0];
    expect(spawn).toBeTypeOf('function');
    vi.mocked(mockClient.extMethod).mockResolvedValue({
      sessionId: 'child-yolo',
    });
    await spawn?.({
      prompt: 'delegate under yolo',
      completion: 'first-turn',
    });
    expect(mockClient.extMethod).toHaveBeenLastCalledWith(
      SERVE_CONTROL_EXT_METHODS.createSubSession,
      expect.objectContaining({ approvalMode: ApprovalMode.YOLO }),
    );
  });

  it('omits approvalMode when continuing an existing child session', async () => {
    mockConfig.getApprovalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock.calls[0]?.[0];
    expect(spawn).toBeTypeOf('function');
    vi.mocked(mockClient.extMethod).mockResolvedValue({
      sessionId: 'kid',
    });
    await spawn?.({
      prompt: 'continue the child',
      completion: 'sent',
      sessionId: 'kid',
    });
    const params = vi.mocked(mockClient.extMethod).mock.calls.at(-1)?.[1] as
      | Record<string, unknown>
      | undefined;
    expect(params).toMatchObject({
      sessionId: 'kid',
      prompt: 'continue the child',
    });
    expect(params).not.toHaveProperty('approvalMode');
  });
});
