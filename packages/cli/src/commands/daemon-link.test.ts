/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import {
  readDaemonDiscoveries,
  resolveDaemonDiscoveryDir,
  type DaemonDiscoveryEntry,
} from '../serve/daemon-discovery.js';
import {
  createDaemonLinkGrant,
  daemonLinkGrantsPath,
  readDaemonLinkGrants,
  revokeDaemonLinkGrant,
} from '../serve/daemon-link-grants.js';
import { writeStderrLine, writeStdoutLine } from '../utils/stdioHelpers.js';
import { daemonCommand } from './daemon.js';

vi.mock('../serve/daemon-discovery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../serve/daemon-discovery.js')>()),
  readDaemonDiscoveries: vi.fn(),
  resolveDaemonDiscoveryDir: vi.fn(),
}));

vi.mock('../serve/daemon-link-grants.js', () => ({
  createDaemonLinkGrant: vi.fn(),
  daemonLinkGrantsPath: vi.fn(),
  readDaemonLinkGrants: vi.fn(),
  revokeDaemonLinkGrant: vi.fn(),
}));

vi.mock('../utils/stdioHelpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/stdioHelpers.js')>()),
  ignoreBrokenPipe: vi.fn(),
  writeStderrLine: vi.fn(),
  writeStdoutLine: vi.fn(),
}));

const DISCOVERY_DIR = '/tmp/link-test-runtime/daemon';
const GRANTS_FILE = `${DISCOVERY_DIR}/grants.json`;

function entry(port: number): DaemonDiscoveryEntry {
  const workspace = `/tmp/project-${port}`;
  return {
    path: `${DISCOVERY_DIR}/daemon-${port}.json`,
    record: {
      v: 1,
      pid: port,
      port,
      hostname: '127.0.0.1',
      url: `http://127.0.0.1:${port}`,
      workspaces: [workspace],
      primaryWorkspace: workspace,
      startedAt: '2026-12-03T00:00:00.000Z',
      auth: 'none',
    },
  };
}

async function invoke(...args: string[]) {
  return await yargs([])
    .strict()
    .exitProcess(false)
    .fail(false)
    .command(daemonCommand)
    .parseAsync(['daemon', 'link', ...args]);
}

describe('qwen daemon link', () => {
  let exitCode: typeof process.exitCode;

  beforeEach(() => {
    exitCode = process.exitCode;
    vi.clearAllMocks();
    vi.mocked(resolveDaemonDiscoveryDir).mockReturnValue(DISCOVERY_DIR);
    vi.mocked(readDaemonDiscoveries).mockReturnValue({
      entries: [entry(4170)],
      invalid: [],
    });
    vi.mocked(daemonLinkGrantsPath).mockReturnValue(GRANTS_FILE);
    vi.mocked(createDaemonLinkGrant).mockResolvedValue({
      grant: {
        id: 'grant-1',
        label: 'devbox',
        secretHash: '0'.repeat(64),
        createdAt: '2026-12-03T00:00:00.000Z',
      },
      secret: 'test-secret',
    });
    vi.mocked(readDaemonLinkGrants).mockResolvedValue([]);
    vi.mocked(revokeDaemonLinkGrant).mockResolvedValue(true);
  });

  afterEach(() => {
    process.exitCode = exitCode;
  });

  it.each([
    { args: ['--workspace'] },
    { args: ['--workspace='] },
    { args: ['--workspace', ''] },
    { args: ['--workspace', '   '] },
    { args: ['--workspace', '/srv/a', '--workspace'] },
    { args: ['--workspace', '/srv/a', '--workspace', '  '] },
  ])(
    'rejects invalid workspace arguments $args before granting',
    async ({ args }) => {
      await expect(invoke('grant', 'devbox', ...args)).rejects.toThrow(
        /workspace/,
      );
      expect(readDaemonDiscoveries).not.toHaveBeenCalled();
      expect(createDaemonLinkGrant).not.toHaveBeenCalled();
      expect(writeStdoutLine).not.toHaveBeenCalled();
    },
  );

  it('passes no workspace scope only when the option is omitted', async () => {
    await invoke('grant', 'devbox');

    expect(readDaemonDiscoveries).toHaveBeenCalledWith(DISCOVERY_DIR);
    expect(daemonLinkGrantsPath).toHaveBeenCalledWith(
      entry(4170).record,
      DISCOVERY_DIR,
    );
    expect(createDaemonLinkGrant).toHaveBeenCalledWith(
      GRANTS_FILE,
      'devbox',
      undefined,
    );
    expect(writeStdoutLine).toHaveBeenCalledExactlyOnceWith('test-secret');
  });

  it('keeps repeated workspace selectors and selects the same daemon in all commands', async () => {
    const target = entry(4171);
    vi.mocked(readDaemonDiscoveries).mockReturnValue({
      entries: [entry(4170), target],
      invalid: [],
    });

    await invoke(
      'grant',
      'devbox',
      '--port',
      '4171',
      '--workspace',
      '/srv/a',
      '--workspace',
      'ws-b',
    );
    await invoke('list', '--port', '4171');
    await invoke('revoke', 'devbox', '--port', '4171');

    expect(vi.mocked(daemonLinkGrantsPath).mock.calls).toEqual([
      [target.record, DISCOVERY_DIR],
      [target.record, DISCOVERY_DIR],
      [target.record, DISCOVERY_DIR],
    ]);
    expect(createDaemonLinkGrant).toHaveBeenCalledWith(GRANTS_FILE, 'devbox', [
      '/srv/a',
      'ws-b',
    ]);
    expect(readDaemonLinkGrants).toHaveBeenCalledWith(GRANTS_FILE);
    expect(revokeDaemonLinkGrant).toHaveBeenCalledWith(GRANTS_FILE, 'devbox');
  });

  it('requires a port when multiple daemons are registered', async () => {
    vi.mocked(readDaemonDiscoveries).mockReturnValue({
      entries: [entry(4170), entry(4171)],
      invalid: [],
    });

    await invoke('grant', 'devbox');

    expect(process.exitCode).toBe(1);
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('Pass --port'),
    );
    expect(createDaemonLinkGrant).not.toHaveBeenCalled();
    expect(writeStdoutLine).not.toHaveBeenCalled();
  });

  it.each([{ port: [] }, { port: ['--port', '4171'] }])(
    'reports when no daemon matches $port',
    async ({ port }) => {
      vi.mocked(readDaemonDiscoveries).mockReturnValue({
        entries: port.length > 0 ? [entry(4170)] : [],
        invalid: [],
      });

      await invoke('list', ...port);

      expect(process.exitCode).toBe(1);
      expect(writeStderrLine).toHaveBeenCalledWith(
        expect.stringContaining('No daemon is registered'),
      );
      expect(readDaemonLinkGrants).not.toHaveBeenCalled();
    },
  );
});
