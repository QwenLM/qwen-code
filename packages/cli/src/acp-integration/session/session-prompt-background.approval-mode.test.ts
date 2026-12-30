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
import {
  mockClient,
  mockConfig,
  setupSessionTests,
} from './__tests__/session-test-fixture.js';

describe('Session sub-session spawner approval mode', () => {
  setupSessionTests();

  it('reads the workspace approval-mode pin fresh at dispatch, not the session boot snapshot', async () => {
    // R1-2: the session's LoadedSettings snapshot is stale after a reload;
    // dispatch must read the pin as the workspace file holds it now. Start
    // with a yolo pin, rewrite the file to default (the reload path writes
    // exactly this) and assert the next spawn carries default, not yolo.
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
        expect.objectContaining({ approvalMode: 'yolo' }),
      );

      writePin('default');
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
});
