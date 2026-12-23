/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yargs from 'yargs';
import {
  readDaemonDiscoveries,
  resolveDaemonDiscoveryDir,
  type DaemonDiscoveryEntry,
} from '@qwen-code/serve/daemon-discovery.js';
import {
  createDaemonLinkGrant,
  daemonLinkGrantsPath,
  readDaemonLinkGrants,
  revokeDaemonLinkGrant,
} from '@qwen-code/serve/daemon-link-grants.js';
import {
  addDaemonLink,
  readDaemonLinks,
  removeDaemonLink,
} from '@qwen-code/serve/daemon-links.js';
import {
  writeStderrLine,
  writeStdoutLine,
} from '@qwen-code/serve/support/utils/stdioHelpers.js';
import { daemonCommand } from './daemon.js';

vi.mock('@qwen-code/serve/daemon-discovery.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@qwen-code/serve/daemon-discovery.js')
  >()),
  readDaemonDiscoveries: vi.fn(),
  resolveDaemonDiscoveryDir: vi.fn(),
}));

vi.mock('@qwen-code/serve/daemon-link-grants.js', () => ({
  createDaemonLinkGrant: vi.fn(),
  daemonLinkGrantsPath: vi.fn(),
  readDaemonLinkGrants: vi.fn(),
  revokeDaemonLinkGrant: vi.fn(),
}));

vi.mock('@qwen-code/serve/daemon-links.js', () => ({
  addDaemonLink: vi.fn(),
  daemonLinksPath: () => '/home/me/.qwen/daemon-links.json',
  readDaemonLinks: vi.fn(),
  removeDaemonLink: vi.fn(),
}));

vi.mock(
  '@qwen-code/serve/support/utils/stdioHelpers.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/utils/stdioHelpers.js')
    >()),
    ignoreBrokenPipe: vi.fn(),
    writeStderrLine: vi.fn(),
    writeStdoutLine: vi.fn(),
  }),
);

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
    vi.mocked(readDaemonLinks).mockReturnValue([]);
  });

  afterEach(() => {
    process.exitCode = exitCode;
  });

  function withStdin(stdin: Readable & { isTTY?: boolean }) {
    const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', {
      value: stdin,
      configurable: true,
    });
    return () => Object.defineProperty(process, 'stdin', original);
  }

  it('adds a link with the secret from standard input', async () => {
    vi.mocked(addDaemonLink).mockResolvedValue({
      name: 'devbox',
      url: 'https://devbox.example',
      secret: 's',
      createdAt: '',
    });
    const restore = withStdin(Readable.from(['the-secret\n']));
    try {
      await invoke('add', 'devbox', 'https://devbox.example', '--allow-http');
    } finally {
      restore();
    }
    expect(addDaemonLink).toHaveBeenCalledWith(
      '/home/me/.qwen/daemon-links.json',
      {
        name: 'devbox',
        url: 'https://devbox.example',
        secret: 'the-secret\n',
        allowHttp: true,
      },
    );
    expect(writeStdoutLine).toHaveBeenCalledWith(
      'Linked "devbox" (https://devbox.example).',
    );
    expect(readDaemonDiscoveries).not.toHaveBeenCalled();
  });

  it('refuses a secret typed at a terminal', async () => {
    const restore = withStdin(
      Object.assign(Readable.from([]), { isTTY: true }),
    );
    try {
      await invoke('add', 'devbox', 'https://devbox.example');
    } finally {
      restore();
    }
    expect(process.exitCode).toBe(1);
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('standard input'),
    );
    expect(addDaemonLink).not.toHaveBeenCalled();
  });

  it('removes a link, and says when none has that name', async () => {
    vi.mocked(removeDaemonLink).mockResolvedValueOnce(true);
    await invoke('remove', 'devbox');
    expect(writeStdoutLine).toHaveBeenCalledWith('Removed "devbox".');
    vi.mocked(removeDaemonLink).mockResolvedValueOnce(false);
    await invoke('remove', 'devbox');
    expect(process.exitCode).toBe(1);
    expect(writeStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('no link is named "devbox"'),
    );
  });

  it('lists links and grants, never a secret', async () => {
    vi.mocked(readDaemonLinks).mockReturnValue([
      {
        name: 'devbox',
        url: 'https://devbox.example',
        secret: 'never-printed',
        createdAt: '2026-12-03T00:00:00.000Z',
      },
    ]);
    await invoke('list');
    const printed = vi
      .mocked(writeStdoutLine)
      .mock.calls.map(([line]) => line)
      .join('\n');
    expect(printed).toContain('Links:\n  devbox  https://devbox.example');
    expect(printed).toContain('No grants.');
    expect(printed).not.toContain('never-printed');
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
