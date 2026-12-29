/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import {
  bindShellSession,
  sampleShellRoots,
  shellObserver,
} from './shell-root-samples.js';
import { ShellExecutionService } from './shellExecutionService.js';

it.runIf(process.platform === 'linux')(
  'observes a real shell in its agent context and releases it on exit',
  async () => {
    const config = {};
    bindShellSession(config, 'live');
    const handle = await runWithAgentContext('sub', async () =>
      ShellExecutionService.execute(
        'sleep 1 # private-command',
        process.cwd(),
        () => {},
        AbortSignal.timeout(3000),
        false,
        shellObserver(config, 'call-1'),
      ),
    );
    try {
      const samples = sampleShellRoots((id) =>
        id === 'live' ? config : undefined,
      );
      expect(samples).toEqual([
        {
          sessionId: 'live',
          pid: handle.pid,
          agentId: 'sub',
          callId: 'call-1',
          rssBytes: expect.any(Number),
        },
      ]);
      expect(sampleShellRoots(() => ({}))).toEqual([]);
    } finally {
      await handle.result;
    }
    expect(sampleShellRoots(() => config)).toEqual([]);
  },
);

it.runIf(process.platform === 'linux')(
  'does not follow a dead PID before registry cleanup',
  async () => {
    const config = {};
    bindShellSession(config, 'live');
    const child = spawn('sleep', ['0.2']);
    const release = shellObserver(config).observeShell?.(child.pid!);
    try {
      expect(sampleShellRoots(() => config)?.[0]?.agentId).toBeNull();
      await once(child, 'exit');
      expect(sampleShellRoots(() => config)).toEqual([]);
    } finally {
      release?.();
    }
  },
);
