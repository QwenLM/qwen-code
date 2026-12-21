/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';

const bundleEntry = path.resolve(
  import.meta.dirname,
  '../../../../dist/cli.js',
);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function waitForJsonLine(
  child: ChildProcess,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let stderr = '';
    const onErr = (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    };
    const cleanup = () => {
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onErr);
      child.off('exit', onExit);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl !== -1) {
        cleanup();
        try {
          resolve(JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>);
        } catch (error) {
          reject(error);
        }
      }
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Bundled worker exited before JSON line (code=${String(code)}, signal=${String(signal)}): ${stderr}`,
        ),
      );
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onErr);
    child.once('exit', onExit);
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// On Windows `child.kill()` terminates the process outright (code === null).
// On Unix, skip only if `dist/cli.js` has not been bundled yet.
describe.skipIf(process.platform === 'win32' || !fs.existsSync(bundleEntry))(
  'bundled dist/cli.js managed-runtime-worker graceful exit after first lazy tool load',
  () => {
    it.each([
      ['normal', 'SIGTERM'],
      ['normal', 'SIGINT'],
      ['standby', 'SIGTERM'],
      ['standby', 'SIGINT'],
    ] as const)(
      'exits with code 0 (not killed by signal) on %s boot + %s after executing read_file',
      async (mode, signal) => {
        const workspace = makeTempDir(`worker-sig-${mode}-${signal}-`);
        const probeFile = path.join(workspace, 'probe.txt');
        fs.writeFileSync(probeFile, 'graceful-shutdown\n');

        // Use a clean environment without host daemon QWEN_* variables so
        // startup does not pre-load `proper-lockfile`/`signal-exit` ahead of
        // the lazy toolset import.
        const cleanEnv: NodeJS.ProcessEnv = {
          PATH: process.env['PATH'] ?? '',
          HOME: process.env['HOME'] ?? workspace,
          TMPDIR: workspace,
          NO_COLOR: '1',
        };
        const args = [bundleEntry, 'managed-runtime-worker'];
        if (mode === 'standby') {
          args.push('--standby');
        }
        const child = spawn(process.execPath, args, {
          env: cleanEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        onTestFinished(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        });

        const boot = {
          type: 'boot',
          version: 1,
          token: 'worker-secret',
          runtimeInstanceId: 'rt-signal-exit',
          runtimeIncarnation: 'inc-signal-exit',
          leaseId: 'lease-signal-exit',
          epoch: 7,
          provisionRequestId: 'prov-signal-exit',
          tenantId: 'tenant-1',
          workspaceId: 'workspace-1',
          workspaceGeneration: '1',
          workspaceCwd: workspace,
          capabilityDigest: `sha256:${'a'.repeat(64)}`,
          isolationClass: 'workspace',
        };

        if (mode === 'standby') {
          const standby = await waitForJsonLine(child);
          expect(standby).toMatchObject({ type: 'standby' });
        }
        child.stdin?.end(JSON.stringify(boot));
        const ready = await waitForJsonLine(child);
        expect(ready).toMatchObject({ type: 'ready', version: 1 });

        const response = await fetch(
          `${String(ready['url'])}/internal/managed-runtime/v2/execute`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${boot.token}`,
              'cache-control': 'no-store',
              'x-qwen-managed-lease-id': boot.leaseId,
              'x-qwen-managed-lease-epoch': String(boot.epoch),
            },
            body: JSON.stringify({
              protocolVersion: 2,
              reference: {
                sessionId: 's1',
                promptId: 'p1',
                callId: 'call-read-1',
                argsDigest: 'digest-read-1',
              },
              toolName: 'read_file',
              input: { file_path: probeFile },
            }),
          },
        );
        expect(response.status).toBe(200);
        const result = (await response.json()) as {
          result?: { executionStatus?: string };
        };
        expect(result.result?.executionStatus).toBe('success');

        const exited = new Promise<{
          code: number | null;
          sig: NodeJS.Signals | null;
        }>((resolve) => {
          child.once('exit', (code, sig) => resolve({ code, sig }));
        });
        child.kill(signal);
        expect(await exited).toEqual({ code: 0, sig: null });
      },
      30_000,
    );
  },
);
