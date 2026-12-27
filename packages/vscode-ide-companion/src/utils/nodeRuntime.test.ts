/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileSyncMock = vi.hoisted(() => vi.fn());
const realpathSyncMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: execFileSyncMock };
});
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, realpathSync: realpathSyncMock };
});
// Every case below stubs `process.platform` to the platform under test, so the
// resolver must see that platform's path semantics rather than the host's. A
// Windows host otherwise splits PATH on ';' and joins directories with
// backslashes, producing candidates such as `\old\bin:\new\bin\node` that no
// Linux `node` path ever matches.
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return { ...actual, delimiter: ':', join: actual.posix.join };
});

import {
  getCliNodeExecutable,
  resetCliNodeExecutableForTesting,
} from './nodeRuntime.js';

const HOST_EXEC_PATH = '/usr/share/code/code';
const WORKSPACE_CWD = '/workspace';
const originalExecPath = process.execPath;

function stubHost({
  platform,
  electron,
}: {
  platform: NodeJS.Platform;
  electron?: string;
}): void {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
  Object.defineProperty(process, 'execPath', {
    value: HOST_EXEC_PATH,
    configurable: true,
    writable: true,
  });
  if (electron) {
    process.versions['electron'] = electron;
  }
}

/** Only the listed files exist; anything else reports ENOENT. */
function stubFileSystem(realPaths: Record<string, string>): void {
  realpathSyncMock.mockImplementation((file: string) => {
    const resolved = realPaths[file];
    if (!resolved) {
      throw Object.assign(new Error(`ENOENT: no such file ${file}`), {
        code: 'ENOENT',
      });
    }
    return resolved;
  });
}

describe('getCliNodeExecutable', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset();
    realpathSyncMock.mockReset().mockImplementation((file: string) => file);
    resetCliNodeExecutableForTesting();
  });

  afterEach(() => {
    delete process.versions['electron'];
    Object.defineProperty(process, 'execPath', {
      value: originalExecPath,
      configurable: true,
      writable: true,
    });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('keeps the host runtime when the extension is not under Electron', () => {
    stubHost({ platform: 'linux' });
    vi.stubEnv('PATH', '/usr/bin');

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe(HOST_EXEC_PATH);
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it('keeps the host runtime outside Linux, where Electron and sharp agree', () => {
    stubHost({ platform: 'darwin', electron: '33.2.0' });
    vi.stubEnv('PATH', '/usr/bin');

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe(HOST_EXEC_PATH);
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it('prefers a system Node under Electron on Linux', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    const nvmNode = '/home/dev/.nvm/versions/node/v24.15.0/bin/node';
    vi.stubEnv('PATH', '/home/dev/.nvm/versions/node/v24.15.0/bin');
    execFileSyncMock.mockReturnValue('v24.15.0\n');

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe(nvmNode);
    expect(execFileSyncMock.mock.calls[0]?.slice(0, 2)).toEqual([
      nvmNode,
      ['--version'],
    ]);
  });

  it('skips a system Node older than the CLI engine requirement', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/old/bin:/new/bin');
    execFileSyncMock.mockImplementation((executable: string) =>
      executable === '/old/bin/node' ? 'v21.99.99\n' : 'v22.12.0\n',
    );

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/new/bin/node');
  });

  it('never probes a PATH entry that is the Electron binary itself', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/ide/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/ide/bin/node': HOST_EXEC_PATH,
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe(HOST_EXEC_PATH);
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it('falls back to the host runtime when no usable system Node exists', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/usr/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/usr/bin/node': '/usr/bin/node',
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    execFileSyncMock.mockImplementation(() => {
      throw new Error('spawn /usr/bin/node ENOENT');
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe(HOST_EXEC_PATH);
    expect(warn.mock.calls[0]?.[0]).toContain('No system Node');
  });

  it('uses a hard-coded fallback Node when PATH offers no suitable Node', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/old/bin');
    execFileSyncMock.mockImplementation((executable: string) =>
      executable === '/old/bin/node' ? 'v20.19.4\n' : 'v22.12.0\n',
    );

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/usr/local/bin/node');
  });

  it('uses the second hard-coded Node when the first fallback is absent', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/old/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/usr/bin/node': '/usr/bin/node',
    });
    execFileSyncMock.mockImplementation((executable: string) =>
      executable === '/old/bin/node' ? 'v20.19.4\n' : 'v22.12.0\n',
    );

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/usr/bin/node');
  });

  it('stops the PATH sweep when the aggregate probe budget is exhausted', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/a/bin:/b/bin:/c/bin');
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    execFileSyncMock.mockImplementation(() => {
      // Each unresponsive wrapper burns one probe timeout.
      now += 3_000;
      throw new Error('ETIMEDOUT');
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe(HOST_EXEC_PATH);
    // 6000ms budget: two 3000ms PATH probes, then the third PATH candidate is
    // skipped, but the two hard-coded fallbacks are still probed.
    expect(execFileSyncMock).toHaveBeenCalledTimes(4);
    expect(execFileSyncMock.mock.calls.map((call) => call[0])).toEqual([
      '/a/bin/node',
      '/b/bin/node',
      '/usr/local/bin/node',
      '/usr/bin/node',
    ]);
    expect(
      execFileSyncMock.mock.calls.map(
        (call) => (call[2] as { timeout?: number } | undefined)?.timeout,
      ),
    ).toEqual([3_000, 3_000, 3_000, 3_000]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('budget');
    expect(warn.mock.calls[0]?.[0]).not.toContain('No system Node');
  });

  it('still resolves a hard-coded fallback Node after the PATH budget is spent', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/a/bin:/b/bin');
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    execFileSyncMock.mockImplementation((executable: string) => {
      if (executable === '/usr/local/bin/node') {
        return 'v22.23.5\n';
      }
      now += 3_000;
      throw new Error('ETIMEDOUT');
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/usr/local/bin/node');
  });

  it('clamps a PATH probe that starts with a partial budget remainder', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/a/bin:/b/bin:/c/bin');
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    execFileSyncMock.mockImplementation(() => {
      // Each unresponsive wrapper burns 2000ms, a non-multiple of the probe
      // timeout, so the third PATH candidate starts with a 2000ms remainder.
      now += 2_000;
      throw new Error('ETIMEDOUT');
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe(HOST_EXEC_PATH);
    expect(
      execFileSyncMock.mock.calls.map(
        (call) => (call[2] as { timeout?: number } | undefined)?.timeout,
      ),
    ).toEqual([3_000, 3_000, 2_000, 3_000, 3_000]);
    // Every candidate was visited; the clipped probe simply failed, so the
    // warning must not claim the sweep was cut short.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('No system Node');
    expect(warn.mock.calls[0]?.[0]).not.toContain('budget');
  });

  it('accepts a clipped PATH probe that answers within its shortened timeout', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/a/bin:/b/bin');
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    execFileSyncMock.mockImplementation((executable: string) => {
      if (executable === '/b/bin/node') return 'v22.23.5\n';
      // A slow wrapper overshoots its own 3000ms timeout.
      now += 4_000;
      throw new Error('ETIMEDOUT');
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/b/bin/node');
    expect(
      execFileSyncMock.mock.calls.map(
        (call) => (call[2] as { timeout?: number } | undefined)?.timeout,
      ),
    ).toEqual([3_000, 2_000]);
  });

  it('does not probe the same file twice through merged-/usr PATH entries', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    const nvmNode = '/opt/nvm/bin/node';
    vi.stubEnv('PATH', '/bin:/usr/bin:/opt/nvm/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      // Merged-/usr distro: `/bin` is a symlink to `/usr/bin`.
      '/bin/node': '/usr/bin/node',
      '/usr/bin/node': '/usr/bin/node',
      [nvmNode]: nvmNode,
    });
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    execFileSyncMock.mockImplementation((executable: string) => {
      if (executable === nvmNode) {
        return 'v22.23.5\n';
      }
      now += 3_000;
      throw new Error('ETIMEDOUT');
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe(nvmNode);
    // `/usr/bin/node` is the same file as `/bin/node`; only the first alias is
    // probed, and the healthy NVM Node is still reached.
    expect(execFileSyncMock.mock.calls.map((call) => call[0])).toEqual([
      '/bin/node',
      nvmNode,
    ]);
  });

  it('still probes a budget-exempt fallback that aliases a skipped PATH entry', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/a/bin:/b/bin:/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/a/bin/node': '/a/bin/node',
      '/b/bin/node': '/b/bin/node',
      // The third PATH entry is skipped by the budget, but it resolves to the
      // same file as the `/usr/bin/node` fallback.
      '/bin/node': '/usr/bin/node',
      '/usr/bin/node': '/usr/bin/node',
    });
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    execFileSyncMock.mockImplementation((executable: string) => {
      if (executable === '/usr/bin/node') return 'v22.23.5\n';
      now += 3_000;
      throw new Error('ETIMEDOUT');
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/usr/bin/node');
    expect(execFileSyncMock.mock.calls.map((call) => call[0])).toContain(
      '/usr/bin/node',
    );
  });

  it('still probes a fallback after a clipped alias probe fails', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/a/bin:/b/bin:/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/a/bin/node': '/a/bin/node',
      '/b/bin/node': '/b/bin/node',
      // The third PATH entry resolves to the `/usr/bin/node` fallback, and is
      // probed with a clipped timeout that fails before the fallback retries.
      '/bin/node': '/usr/bin/node',
      '/usr/bin/node': '/usr/bin/node',
    });
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    execFileSyncMock.mockImplementation((executable: string) => {
      if (executable === '/usr/bin/node') return 'v22.23.5\n';
      now += executable === '/a/bin/node' ? 3_000 : 1_000;
      throw new Error('ETIMEDOUT');
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/usr/bin/node');
  });

  it('does not repeat a clipped probe that answered below the engine floor', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/a/bin:/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/a/bin/node': '/a/bin/node',
      '/bin/node': '/usr/bin/node',
      '/usr/local/bin/node': '/usr/local/bin/node',
      '/usr/bin/node': '/usr/bin/node',
    });
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    execFileSyncMock.mockImplementation((executable: string) => {
      if (executable === '/a/bin/node') {
        // Overshoots its own 3000ms timeout, leaving a 2000ms clip for `/bin`.
        now += 4_000;
        throw new Error('ETIMEDOUT');
      }
      return 'v20.19.4\n';
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe(HOST_EXEC_PATH);
    const probed = execFileSyncMock.mock.calls.map((call) => call[0]);
    // `/bin/node` answered during its clipped probe, so the same file must not
    // be probed again through the `/usr/bin/node` fallback.
    expect(probed).toEqual(['/a/bin/node', '/bin/node', '/usr/local/bin/node']);
    expect(probed).not.toContain('/usr/bin/node');
  });

  it('validates cwd-dependent shims and caches the selected runtime per workspace', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/shim/bin:/new/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/shim/bin/node': '/shim/bin/node',
      '/new/bin/node': '/new/bin/node',
    });
    execFileSyncMock.mockImplementation(
      (executable: string, _args: string[], options: { cwd?: string }) =>
        executable === '/shim/bin/node' && options.cwd === '/legacy-workspace'
          ? 'v18.20.0\n'
          : 'v24.15.0\n',
    );

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/shim/bin/node');
    expect(getCliNodeExecutable('/legacy-workspace')).toBe('/new/bin/node');
    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/shim/bin/node');
    expect(getCliNodeExecutable('/legacy-workspace')).toBe('/new/bin/node');
    expect(execFileSyncMock).toHaveBeenCalledTimes(3);
  });

  it('never resolves a relative PATH entry to a relative executable', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '.');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      // Map the relative candidate so realpathSync does not skip it: without
      // the filter the resolver would probe `node` and return this path.
      node: '/ws/bin/node',
      '/usr/local/bin/node': '/usr/local/bin/node',
    });
    execFileSyncMock.mockImplementation((executable: string) =>
      executable === 'node' ? 'v24.15.0\n' : 'v22.12.0\n',
    );

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/usr/local/bin/node');
    expect(execFileSyncMock.mock.calls.some((call) => call[0] === 'node')).toBe(
      false,
    );
  });

  it('returns the resolved real path rather than the raw PATH candidate', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/symlink/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/symlink/bin/node': '/real/bin/node',
    });
    execFileSyncMock.mockReturnValue('v24.15.0');

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/real/bin/node');
  });

  it('probes with a hard kill so a SIGTERM-ignoring wrapper cannot hang the host', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/new/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/new/bin/node': '/new/bin/node',
    });
    execFileSyncMock.mockReturnValue('v24.15.0');

    getCliNodeExecutable(WORKSPACE_CWD);

    expect(execFileSyncMock.mock.calls[0]?.[2]).toMatchObject({
      timeout: 3_000,
      killSignal: 'SIGKILL',
    });
  });

  it('re-resolves when the cached runtime disappears', () => {
    stubHost({ platform: 'linux', electron: '33.2.0' });
    vi.stubEnv('PATH', '/old/bin:/new/bin');
    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/old/bin/node': '/old/bin/node',
    });
    execFileSyncMock.mockImplementation((executable: string) =>
      executable === '/old/bin/node' ? 'v24.15.0\n' : 'v22.12.0\n',
    );

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/old/bin/node');

    stubFileSystem({
      [HOST_EXEC_PATH]: HOST_EXEC_PATH,
      '/new/bin/node': '/new/bin/node',
    });

    expect(getCliNodeExecutable(WORKSPACE_CWD)).toBe('/new/bin/node');
  });
});
