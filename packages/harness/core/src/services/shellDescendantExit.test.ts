/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import {
  clearCommandQueue,
  getCommandQueueSnapshot,
} from './messageQueueManager.js';
import { ShellExecutionService } from './shellExecutionService.js';

it(
  'notifies after a descendant exits even when its standard streams are redirected',
  async () => {
    const cwd = await mkdtemp(path.join(tmpdir(), 'qoder-bash-descendant-'));
    const release = path.join(cwd, 'release');
    const customContext = { tenant: 'test' };
    clearCommandQueue();
    try {
      const workerCommand =
        process.platform === 'linux' ? 'setsid bash worker.sh' : 'bash worker.sh';
      await writeFile(
        path.join(cwd, 'launch.sh'),
        `${workerCommand} </dev/null >/dev/null 2>&1 &\necho launched\n`,
      );
      await writeFile(
        path.join(cwd, 'worker.sh'),
        'for ((i=0; i<100; i++)); do [[ -e release ]] && exit 7; sleep 0.05; done\n',
      );
      const { result } = await ShellExecutionService.execute(
        'bash launch.sh',
        cwd,
        () => {},
        new AbortController().signal,
        {
          shellType: 'bash',
          taskKind: 'bash',
          sessionId: 'setsid-notification',
          ownerAgentId: 'download-owner',
          toolUseId: 'download-call',
          customContext,
          absoluteTimeout: 3000,
          preventCwdChanges: true,
          sanitizationConfig: {
            enableEnvironmentVariableRedaction: false,
            allowedEnvironmentVariables: [],
            blockedEnvironmentVariables: [],
          },
        },
      );
      const completed = await result;
      expect(completed.exitCode).toBe(0);
      expect(completed.output.trim()).toBe('launched');
      expect(getCommandQueueSnapshot()).toHaveLength(0);
      await delay(400);
      await writeFile(release, '');
      await vi.waitFor(
        () => expect(getCommandQueueSnapshot()).toHaveLength(1),
        { timeout: 3000 },
      );
      const [notification] = getCommandQueueSnapshot();
      expect(notification).toMatchObject({
        sessionId: 'setsid-notification',
        targetAgentId: 'download-owner',
        commandMode: 'task-notification',
        customContext,
      });
      expect(notification.prompt).toContain('<tool-use-id>download-call</tool-use-id>');
      expect(notification.prompt).toContain('<status>stopped</status>');
      expect(notification.prompt).toContain('exit status is unavailable');
    } finally {
      clearCommandQueue();
      await rm(cwd, { recursive: true, force: true });
    }
  },
  10000,
);
