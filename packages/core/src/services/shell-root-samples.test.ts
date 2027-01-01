/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import {
  bindShellSession,
  sampleShellRoots,
  shellObserver,
} from './shell-root-samples.js';
import { ShellExecutionService } from './shellExecutionService.js';

it.runIf(process.platform === 'linux')(
  'observes a real shell in its agent context',
  async () => {
    const config = {};
    bindShellSession(config, 'live');
    const derived = Object.create(Object.create(config)) as object;
    const handle = await runWithAgentContext('代码审查', async () =>
      ShellExecutionService.execute(
        'sleep 1 # private-command',
        process.cwd(),
        () => {},
        AbortSignal.timeout(3000),
        false,
        shellObserver(derived, 'call-1'),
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
          agentId: '代码审查',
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
  'releases exited shell slots for new observations',
  async () => {
    const config = {};
    bindShellSession(config, 'live');
    const observer = shellObserver(config);
    const controllers = Array.from({ length: 32 }, () => new AbortController());
    const handles: Array<
      Awaited<ReturnType<typeof ShellExecutionService.execute>>
    > = [];
    let overflowRelease: (() => void) | undefined;
    try {
      for (const controller of controllers) {
        handles.push(
          await ShellExecutionService.execute(
            'sleep 60',
            process.cwd(),
            () => {},
            controller.signal,
            false,
            observer,
          ),
        );
      }
      expect(sampleShellRoots(() => config)).toHaveLength(32);
      overflowRelease = observer.observeShell?.(process.pid);
      expect(overflowRelease).toBeUndefined();
    } finally {
      overflowRelease?.();
      controllers.forEach((controller) => controller.abort());
      await Promise.all(handles.map((handle) => handle.result));
    }
    const next = await ShellExecutionService.execute(
      'sleep 1',
      process.cwd(),
      () => {},
      AbortSignal.timeout(3000),
      false,
      observer,
    );
    try {
      expect(sampleShellRoots(() => config)).toEqual([
        {
          sessionId: 'live',
          pid: next.pid,
          agentId: null,
          rssBytes: expect.any(Number),
        },
      ]);
    } finally {
      await next.result;
    }
  },
  15_000,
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

it.runIf(process.platform === 'linux')(
  'ignores a live process outside the child tree',
  () => {
    const config = {};
    bindShellSession(config, 'live');
    const release = shellObserver(config).observeShell?.(process.ppid);
    try {
      expect(release).toBeTypeOf('function');
      expect(sampleShellRoots(() => config)).toEqual([]);
    } finally {
      release?.();
    }
  },
);

it.runIf(process.platform === 'linux')(
  'ignores an unreaped zombie child',
  async () => {
    const config = {};
    bindShellSession(config, 'live');
    const child = spawn('true', { stdio: 'ignore' });
    const exited = once(child, 'exit');
    const release = shellObserver(config).observeShell?.(child.pid!);
    let state = '';
    try {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try {
          const status = readFileSync(`/proc/${child.pid}/status`, 'utf8');
          state = /^State:\s+(\S+)/m.exec(status)?.[1] ?? '';
          if (state === 'Z') break;
        } catch {
          // The proc entry may not be readable until the child is scheduled.
        }
      }
      expect(state).toBe('Z');
      expect(sampleShellRoots(() => config)).toEqual([]);
    } finally {
      release?.();
      await exited;
    }
  },
  10_000,
);

it.runIf(process.platform === 'linux')(
  'evicts roots whose session no longer resolves and reuses the slot',
  () => {
    const config = {};
    bindShellSession(config, 'live');
    const observer = shellObserver(config);
    const releases: Array<(() => void) | undefined> = [];
    try {
      for (let i = 0; i < 32; i++) {
        releases.push(observer.observeShell?.(process.ppid));
      }
      expect(releases.every((release) => typeof release === 'function')).toBe(
        true,
      );
      expect(observer.observeShell?.(process.ppid)).toBeUndefined();
      expect(sampleShellRoots(() => undefined)).toEqual([]);
      const reused = observer.observeShell?.(process.ppid);
      expect(reused).toBeTypeOf('function');
      reused?.();
    } finally {
      releases.forEach((release) => release?.());
    }
  },
);
