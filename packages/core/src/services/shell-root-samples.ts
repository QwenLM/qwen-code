/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { closeSync, openSync, readSync } from 'node:fs';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';

interface Root {
  pid: number;
  sessionId: string;
  agentId: string | null;
  callId?: string;
}

const owners = new WeakMap<object, string>();
const roots = new Map<number, { owner: object; root: Root }>();

export function bindShellSession(config: object, sessionId: string) {
  owners.set(config, sessionId);
}

function boundConfig(
  config: object,
): { owner: object; sessionId: string } | undefined {
  for (
    let current: object | null = config;
    current;
    current = Object.getPrototypeOf(current)
  ) {
    const sessionId = owners.get(current);
    if (sessionId) return { owner: current, sessionId };
  }
  return undefined;
}

export function shellObserver(config: object, callId?: string) {
  if (process.platform !== 'linux') return {};
  const bound = boundConfig(config);
  if (!bound) return {};
  const { owner, sessionId } = bound;
  const agentId = getCurrentAgentId();
  return {
    observeShell(pid: number) {
      if (roots.size >= 32) return;
      // An open procfs descriptor stays tied to this task even after PID reuse.
      let fd: number;
      try {
        fd = openSync(`/proc/${pid}/status`, 'r');
      } catch {
        return;
      }
      roots.set(fd, {
        owner,
        root: { pid, sessionId, agentId, callId },
      });
      return () => {
        if (roots.delete(fd)) closeSync(fd);
      };
    },
  };
}

export function sampleShellRoots(
  current: (sessionId: string) => object | undefined,
) {
  if (process.platform !== 'linux') return undefined;
  const samples: Array<Root & { rssBytes?: number }> = [];
  if (!roots.size) return samples;
  const buffer = Buffer.alloc(4096);
  for (const [fd, { owner, root }] of roots) {
    if (current(root.sessionId) !== owner) {
      if (roots.delete(fd)) closeSync(fd);
      continue;
    }
    try {
      const status = buffer.toString(
        'utf8',
        0,
        readSync(fd, buffer, 0, buffer.length, 0),
      );
      if (
        Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]) !== process.pid ||
        /^State:\s+[ZX]/m.test(status)
      )
        continue;
      const kb = /^VmRSS:\s+(\d+) kB/m.exec(status)?.[1];
      samples.push({ ...root, ...(kb ? { rssBytes: Number(kb) * 1024 } : {}) });
    } catch {
      // An exited task cannot be read, even before the exit callback runs.
    }
  }
  return samples;
}
