/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import { writeDaemonDiscovery } from '../../daemon-discovery.js';
import { accessAuditPathForDaemonLog } from '../../server/audit-sink.js';
import { daemonCommand } from './daemon.js';

function run(...args: string[]) {
  return yargs([])
    .exitProcess(false)
    .fail(false)
    .command(daemonCommand)
    .parseAsync(['daemon', 'audit', ...args]);
}

describe('qwen daemon audit', () => {
  let dir: string;
  let file: string;
  let output: string;
  let errorOutput: string;
  const exitCode = process.exitCode;

  function register(
    port: number,
    auditLogPath?: string,
    logPath = path.join(dir, 'daemon.log'),
  ) {
    writeDaemonDiscovery({
      v: 1,
      pid: process.pid,
      port,
      hostname: '127.0.0.1',
      url: `http://127.0.0.1:${port}`,
      workspaces: [dir],
      primaryWorkspace: dir,
      startedAt: new Date().toISOString(),
      auth: 'none',
      logPath,
      auditLogPath,
    });
  }

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-audit-'));
    vi.stubEnv('QWEN_RUNTIME_DIR', dir);
    file = path.join(dir, 'audit.log');
    output = '';
    errorOutput = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
      output += String(text);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
      errorOutput += String(text);
      return true;
    });
  });

  afterEach(async () => {
    process.exitCode = exitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('does not expose the logs-only --source option', () => {
    const parser = yargs([]).exitProcess(false).strict().command(daemonCommand);
    expect(() =>
      parser.parse(['daemon', 'audit', '--source', 'server']),
    ).toThrow(/source/);
  });

  it('selects by port and prints only the last requested JSONL records', async () => {
    register(4170);
    register(4171, file);
    await fs.writeFile(file, '{"n":1}\n{"n":2}\n');
    await run('--port', '4171', '--lines', '1');
    expect(output).toBe('{"n":2}\n');
  });

  it('accepts a fallback run audit path under the stable audits directory', async () => {
    const daemonDir = path.join(dir, 'daemon');
    const logPath = path.join(
      daemonDir,
      'runs',
      'run-22222222222222222222222222222222',
      'daemon.log',
    );
    const fallbackAudit = accessAuditPathForDaemonLog(logPath);
    expect(fallbackAudit).toBeDefined();
    await fs.mkdir(path.dirname(fallbackAudit!), { recursive: true });
    await fs.writeFile(fallbackAudit!, '{"fallback":true}\n');
    register(4170, fallbackAudit!, logPath);
    await run();
    expect(output).toBe('{"fallback":true}\n');
  });

  it.each(['missing', 'wrong name', 'wrong directory', 'missing log'])(
    'rejects %s discovery paths',
    async (mode) => {
      await fs.writeFile(file, 'private\n');
      const other = path.join(dir, 'other.log');
      await fs.writeFile(other, 'private\n');
      register(
        4170,
        mode === 'missing' ? undefined : mode === 'wrong name' ? other : file,
        mode === 'wrong directory'
          ? path.join(dir, 'sub', 'daemon.log')
          : mode === 'missing log'
            ? ''
            : undefined,
      );
      await run();
      expect(process.exitCode).toBe(1);
      expect(output).toBe('');
    },
  );

  it.each([
    'hardlink',
    'directory',
    ...(process.platform === 'win32' ? [] : ['symlink']),
  ])('rejects a %s', async (type) => {
    register(4170, file);
    const other = path.join(dir, 'other.log');
    await fs.writeFile(other, 'private\n');
    if (type === 'directory') await fs.mkdir(file);
    else if (type === 'symlink') await fs.symlink(other, file);
    else await fs.link(other, file);
    await run();
    expect(process.exitCode).toBe(1);
    expect(output).toBe('');
  });

  it('drains the old file, skips linked replacements and follows the new file', async () => {
    register(4170, file);
    await fs.writeFile(file, 'first\nsecond\n');
    const initialListeners = process.listeners('SIGINT');
    const following = run('-n', '1', '-f');
    try {
      await vi.waitFor(() => {
        expect(output).toBe('second\n');
        expect(process.listenerCount('SIGINT')).toBeGreaterThan(
          initialListeners.length,
        );
      });
      await fs.appendFile(file, 'third\n');
      await fs.rename(file, `${file}.1`);
      const other = path.join(dir, 'other.log');
      await fs.writeFile(other, 'private\n');
      await fs.link(other, file);
      await vi.waitFor(() => expect(output).toBe('second\nthird\n'));
      await vi.waitFor(() =>
        expect(errorOutput).toContain(
          'refusing to read a hard-linked audit file',
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(
        errorOutput.match(/refusing to read a hard-linked audit file/g),
      ).toHaveLength(1);
      await fs.unlink(file);
      await fs.writeFile(file, 'fourth\n');
      await vi.waitFor(() => expect(output).toBe('second\nthird\nfourth\n'));
    } finally {
      const stop = process
        .listeners('SIGINT')
        .find((listener) => !initialListeners.includes(listener));
      stop?.('SIGINT');
      await following;
    }
  });
});
