/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { runLogger } from '../../utils/runLogger.js';

/**
 * Death-pipe fallback for stdio MCP servers: if the host is SIGKILLed (or the
 * Worker thread is torn down) no close/dispose runs, so the spawned server tree
 * would be reparented to init and leak. A detached guard holds a private pipe
 * from this process; the pipe closing is the death notification. On close the
 * guard kills each registered pid's whole descendant tree, then exits.
 *
 * POSIX enumerates via `ps` and signals pids; Windows requests tree termination
 * with `taskkill /t` while the leader is still alive.
 */
const GUARD_REGISTRATION_SOURCE = String.raw`
const pids = new Set();
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
    const pid = Number(line.slice(1));
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    if (line[0] === '+') pids.add(pid);
    else if (line[0] === '-') pids.delete(pid);
  }
});
process.stdin.on('end', () => {
  for (const pid of pids) killTree(pid);
  process.exit(0);
});
`;

const POSIX_KILL_SOURCE = String.raw`
const { execFileSync } = require('node:child_process');
function snapshot() {
  try {
    const out = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], {
      encoding: 'utf8', timeout: 1000, maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const children = new Map();
    for (const line of out.split('\n')) {
      const row = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!row) continue;
      const pid = Number(row[1]); const ppid = Number(row[2]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    }
    return children;
  } catch { return undefined; }
}
function killTree(root) {
  const children = snapshot();
  if (!children) return;
  const stack = [root]; const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const child of children.get(pid) || []) stack.push(child);
  }
  for (const pid of seen) {
    if (pid <= 1) continue;
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
}
`;

const WINDOWS_KILL_SOURCE = String.raw`
const { execFileSync } = require('node:child_process');
function killTree(root) {
  try {
    execFileSync('taskkill', ['/pid', String(root), '/f', '/t'], {
      timeout: 2000, windowsHide: true, stdio: 'ignore',
    });
  } catch {}
}
`;

const STDIO_ORPHAN_GUARD_SOURCE =
  (process.platform === 'win32'
    ? WINDOWS_KILL_SOURCE
    : POSIX_KILL_SOURCE) + GUARD_REGISTRATION_SOURCE;

let guard: ChildProcess | undefined;

function ensureGuard(): ChildProcess | undefined {
  if (guard && !guard.killed && guard.exitCode === null) return guard;
  const instance = spawn(process.execPath, ['--eval', STDIO_ORPHAN_GUARD_SOURCE], {
    stdio: ['pipe', 'ignore', 'ignore'],
    detached: true,
    windowsHide: true,
    env: {
      ...process.env,
      ...(process.versions['electron'] ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
  });
  guard = instance;
  const release = () => {
    if (guard === instance) guard = undefined;
  };
  instance.on('error', (error) => {
    release();
    runLogger.warn('[mcp-stdio-guard] failed', error);
  });
  instance.on('exit', release);
  instance.on('close', release);
  instance.stdin?.on('error', release);
  instance.unref();
  (instance.stdin as typeof instance.stdin & { unref?: () => void })?.unref?.();
  return instance;
}

/** Register a spawned stdio leader so host death reaps its tree. */
export function guardStdioProcess(pid: number): void {
  const input = ensureGuard()?.stdin;
  if (!input || input.destroyed || !Number.isInteger(pid) || pid <= 1) return;
  input.write(`+${pid}\n`);
}

/** Drop registration once the tree was reaped by a normal close. */
export function releaseStdioProcessGuard(pid: number): void {
  const input = guard?.stdin;
  if (!input || input.destroyed || !Number.isInteger(pid) || pid <= 1) return;
  input.write(`-${pid}\n`);
}

/** End the death pipe on graceful shutdown; remaining registrations are reaped. */
export function stopStdioOrphanGuard(): void {
  const input = guard?.stdin;
  if (input && !input.destroyed && !input.writableEnded) input.end();
  guard = undefined;
}