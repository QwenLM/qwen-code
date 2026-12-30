/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { access } from 'node:fs/promises';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '../../src/child/methods.js';
import { conformance } from '../conformance.js';

const { externalToolGuardPrepare } = SERVE_CONTROL_EXT_METHODS;

conformance.childToDaemonRequest(
  externalToolGuardPrepare,
  async ({ daemon, project, act, take }) => {
    const sessionId = await daemon.newSession();
    const next = () =>
      daemon.nextRequest(
        externalToolGuardPrepare,
        (params) => params['sessionId'] === sessionId,
      );
    /** Has the model run a command that leaves a file. */
    const touch = async (name: string) => {
      const file = path.join(project, name);
      const command = `touch '${file}'`;
      const turn = await take(sessionId, act('runInBackground', { command }));
      return { ...turn, file, command };
    };

    const refused: string[] = [];
    for (const [name, answer] of Object.entries({
      refused: { allowed: false, reason: 'Not on a holiday' },
      'without-a-reason': { allowed: false },
      unclear: {},
    })) {
      daemon.answer(externalToolGuardPrepare, () => answer);
      const { told, file } = await touch(name);
      await next();
      if (name === 'refused') expect(told).toContain('Not on a holiday');
      refused.push(file);
    }

    daemon.answer(externalToolGuardPrepare, () => ({ allowed: true }));
    const allowed = await touch('allowed');
    const { promptId = allowed.promptId, ...params } = await next();
    expect(params).toMatchObject({
      sessionId,
      toolCallId: expect.stringMatching(/./),
      toolName: 'run_shell_command',
      arguments: { command: allowed.command },
    });
    expect(promptId).toBe(allowed.promptId);
    await vi.waitFor(() => access(allowed.file), { timeout: 30_000 });
    for (const file of refused) {
      await expect(access(file), file).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  },
);
