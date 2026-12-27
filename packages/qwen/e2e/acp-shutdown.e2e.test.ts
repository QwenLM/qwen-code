/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync, spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';
import { describe, expect, it, onTestFinished } from 'vitest';
import { reply, startFakeModel } from './helpers/fake-model.js';
import {
  fakeProviderSettings,
  killGroup,
  newSandbox,
  qwen,
} from './helpers/run-qwen.js';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';

async function until<T>(
  what: string,
  probe: () => Promise<T | undefined> | T | undefined,
  onTimeout?: () => string,
): Promise<T> {
  const deadline = Date.now() + 45_000;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      const detail = onTimeout ? `\n${onTimeout()}` : '';
      throw new Error(`timed out waiting for ${what}${detail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function processTree(root: number): number[] {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number));
  const tree = [root];
  for (const pid of tree) {
    for (const [child, parent] of rows) if (parent === pid) tree.push(child!);
  }
  return tree;
}

function killAll(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

describe.skipIf(process.platform === 'win32')(
  'ACP child clean shutdown',
  () => {
    it.each(['SIGTERM', 'SIGINT'] as const)(
      'qwen --acp exits with code 0 on %s',
      async (signal) => {
        const sandbox = await newSandbox();
        const fake = await startFakeModel([]);
        await sandbox.writeUserSettings(fakeProviderSettings(fake.baseUrl));
        const cli = qwen('--acp');
        const child = spawn(cli.command, cli.args, {
          cwd: sandbox.project,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: sandbox.env,
        });
        let stderr = '';
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
        });
        const exitPromise = new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve) => {
          child.once('exit', (code, exitSignal) =>
            resolve({ code, signal: exitSignal }),
          );
        });
        onTestFinished(async () => {
          killGroup(child.pid);
          await exitPromise;
          await fake.close();
        });

        const connection = new ClientSideConnection(
          () => ({
            sessionUpdate: async () => {},
            requestPermission: async () => ({
              outcome: { outcome: 'cancelled' },
            }),
          }),
          ndJsonStream(
            Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
            Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
          ),
        );

        await connection.initialize({
          protocolVersion: 1,
          clientCapabilities: {},
        });

        child.kill(signal);
        const exit = await exitPromise;
        expect(exit, stderr).toEqual({ code: 0, signal: null });
      },
    );

    it('qwen serve tears down ACP child cleanly when archiving the last active session and on SIGTERM', async () => {
      const sandbox = await newSandbox();
      const fake = await startFakeModel([reply('ok')]);
      await sandbox.writeUserSettings(fakeProviderSettings(fake.baseUrl));
      const cli = qwen(
        'serve',
        '--port=0',
        '--hostname=127.0.0.1',
        '--channel-idle-timeout-ms=0',
      );
      const child = spawn(cli.command, cli.args, {
        cwd: sandbox.project,
        env: {
          ...sandbox.env,
          // Disables startup preheat's 10-minute keepalive window so closing the
          // last active session reaps the ACP child immediately.
          VITEST_WORKER_ID: '1',
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        output += chunk;
      });
      const exitPromise = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve) => {
        child.once('exit', (code, exitSignal) =>
          resolve({ code, signal: exitSignal }),
        );
      });
      onTestFinished(async () => {
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          killAll(processTree(child.pid));
        }
        killGroup(child.pid);
        await exitPromise;
        await fake.close();
      });

      const url = await until('serve listener', () => {
        if (child.exitCode !== null)
          throw new Error(`serve exited:\n${output}`);
        return /listening on (http:\S+)/.exec(output)?.[1];
      });

      const createRes = await until('POST /session', async () => {
        const res = await fetch(`${url}/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: SESSION_ID,
            approvalMode: 'default',
          }),
        });
        return res.status === 503 ? undefined : res;
      });
      expect(createRes.status, output).toBe(200);

      const archiveRes = await fetch(`${url}/sessions/archive`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionIds: [SESSION_ID] }),
      });
      expect(archiveRes.status, output).toBe(200);

      await until(
        'clean ACP channel exit after archive',
        () =>
          output.includes(
            'qwen serve: channel exited (code=0, signal=none, transport=ok, 0 session(s) torn down)',
          )
            ? true
            : undefined,
        () => output,
      );
      expect(output).not.toContain('channel kill failed');
      expect(output).not.toContain('exited uncleanly');
      expect(output).not.toContain('code=143');
      expect(output).not.toContain('ndjson_unexpected_eof');

      // Start another active session, then stop qwen serve via SIGTERM and verify
      // clean daemon + ACP child shutdown.
      const secondId = '33333333-3333-4333-8333-333333333333';
      const secondRes = await fetch(`${url}/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId: secondId,
          approvalMode: 'default',
        }),
      });
      expect(secondRes.status, output).toBe(200);

      const tree = processTree(child.pid!);
      expect(tree.length).toBeGreaterThan(1);
      child.kill('SIGTERM');

      const serveExit = await exitPromise;
      await until('process tree exit', () =>
        tree.some(alive) ? undefined : true,
      );
      expect(serveExit, output).toEqual({ code: 0, signal: null });
      expect(output).not.toContain('channel kill failed');
      expect(output).not.toContain('exited uncleanly');
      expect(output).not.toContain('ACP process registry shutdown error');
      expect(output).not.toContain('code=143');
    });
  },
);
