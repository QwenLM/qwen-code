/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import http from 'node:http';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installManagedLocalRuntime,
  ManagedLocalDownloadError,
} from './managed-local-download.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));

describe('Managed server first-use download', () => {
  const version = '0.25.4-preview.1';
  const target = 'darwin-arm64';
  const name = `qwen-managed-agent-server-${version}.jar`;
  const jar = Buffer.concat([
    Buffer.from('504b0304', 'hex'),
    Buffer.from('server fixture'),
  ]);
  const digest = createHash('sha256').update(jar).digest('hex');
  let root: string;
  let directory: string;
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;
  const response = (url: string) =>
    url.endsWith('.sha256')
      ? new Response(`${digest}  ${name}\n`)
      : new Response(jar);

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'managed-download-'));
    directory = path.join(root, version, target);
    fetchMock = vi.fn<typeof fetch>(async (url) => response(String(url)));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  const install = () => installManagedLocalRuntime(version, target, directory);

  it('downloads the exact CLI version once, checks it, and installs a system-Java payload', async () => {
    await install();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v${version}/${name}.sha256`,
      `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v${version}/${name}`,
    ]);
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
    expect(
      JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8')),
    ).toEqual({
      schemaVersion: 1,
      cliVersion: version,
      runtimeVersion: version,
      protocolVersion: 1,
      target,
      javaMajor: 21,
      javaSource: 'system',
      serverSha256: digest,
    });
    expect((await readdir(directory)).sort()).toEqual([
      'manifest.json',
      'server.jar',
    ]);
    if (process.platform !== 'win32') {
      expect((await lstat(directory)).mode & 0o777).toBe(0o700);
      expect(
        (await lstat(path.join(directory, 'server.jar'))).mode & 0o777,
      ).toBe(0o600);
    }
    fetchMock.mockRejectedValue(new Error('offline'));
    await install();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'classifies an unreadable bundled JRE source as a verification failure',
    async () => {
      const jre = path.join(root, 'source-jre');
      await mkdir(path.join(jre, 'lib'), { recursive: true });
      const secret = path.join(jre, 'lib', 'secret');
      await writeFile(secret, 'x');
      await chmod(secret, 0o000);
      const error = await installManagedLocalRuntime(
        version,
        target,
        directory,
        { bundledJre: jre },
      ).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(ManagedLocalDownloadError);
      expect((error as ManagedLocalDownloadError).category).toBe(
        'verification',
      );
      expect((error as Error).message).toContain(
        'Bundled Java entry is unreadable',
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a bundled JRE symlink that escapes the source directory',
    async () => {
      const jre = path.join(root, 'source-jre');
      await mkdir(path.join(jre, 'lib'), { recursive: true });
      const outside = path.join(root, 'outside.txt');
      await writeFile(outside, 'outside');
      await symlink(outside, path.join(jre, 'lib', 'escape'));
      const error = await installManagedLocalRuntime(
        version,
        target,
        directory,
        { bundledJre: jre },
      ).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(ManagedLocalDownloadError);
      expect((error as ManagedLocalDownloadError).category).toBe(
        'verification',
      );
      expect((error as Error).message).toContain(
        'symlink escapes the runtime directory',
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'cleans read-only copied JRE directories and retries after failure',
    async () => {
      const jre = path.join(root, 'readonly-jre');
      const lib = path.join(jre, 'lib');
      await mkdir(lib, { recursive: true });
      await writeFile(path.join(lib, 'data.txt'), 'data');
      await chmod(lib, 0o555);
      try {
        await expect(
          installManagedLocalRuntime(version, target, directory, {
            bundledJre: jre,
            verifyBeforePublish: async () => {
              throw new Error('verification failed');
            },
          }),
        ).rejects.toThrow('runtime verification failed');
        expect(
          (await readdir(path.dirname(directory))).filter((entry) =>
            entry.startsWith(`.${target}-download-`),
          ),
        ).toEqual([]);
        await installManagedLocalRuntime(version, target, directory, {
          bundledJre: jre,
        });
        expect((await lstat(directory)).isDirectory()).toBe(true);
      } finally {
        await chmod(lib, 0o755);
      }
    },
  );

  it('falls back to the same version on GitHub when the OSS release is unavailable', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('aliyuncs.com')
        ? new Response('', { status: 404 })
        : response(String(url)),
    );
    await install();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v${version}/${name}.sha256`,
      `https://github.com/QwenLM/qwen-code/releases/download/v${version}/${name}.sha256`,
      `https://github.com/QwenLM/qwen-code/releases/download/v${version}/${name}`,
    ]);
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
  });

  it('discards a corrupt mirror download before installing a verified fallback', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('aliyuncs.com') && !String(url).endsWith('.sha256')
        ? new Response('corrupt')
        : response(String(url)),
    );
    await install();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
    expect(await readdir(path.dirname(directory))).toEqual([target]);
  });

  it('serializes simultaneous installations and reuses the winner without downloading again', async () => {
    await Promise.all([install(), install()]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
  }, 10_000);

  it('cleans abandoned staging directories and safely retries a failed installation', async () => {
    await mkdir(
      path.join(path.dirname(directory), `.${target}-download-abandoned`),
      { recursive: true },
    );
    fetchMock.mockRejectedValue(new Error('connection interrupted'));
    await expect(install()).rejects.toThrow(`v${version} (${target})`);
    expect(await readdir(path.dirname(directory))).toEqual([]);
    fetchMock.mockImplementation(async (url) => response(String(url)));
    await install();
    expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);
  });

  it('does not replace an existing payload even if it is incomplete', async () => {
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'server.jar'),
      'existing damaged payload',
    );
    await install();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readFile(path.join(directory, 'server.jar'), 'utf8')).toBe(
      'existing damaged payload',
    );
  });

  it.each([
    'mismatch',
    'wrong-name',
    'oversized-checksum',
    'wrong-jar',
    'oversized-jar',
    'broken-stream',
  ])('refuses %s without publishing any partial runtime', async (failure) => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).endsWith('.sha256')) {
        if (failure === 'mismatch')
          return new Response(`${'0'.repeat(64)}  ${name}\n`);
        if (failure === 'wrong-name')
          return new Response(`${digest}  another.jar\n`);
        if (failure === 'oversized-checksum')
          return new Response('x'.repeat(1025));
        if (failure === 'wrong-jar')
          return new Response(
            `${createHash('sha256').update('not a jar').digest('hex')}  ${name}\n`,
          );
        return response(String(url));
      }
      if (failure === 'wrong-jar') return new Response('not a jar');
      if (failure === 'oversized-jar')
        return new Response(jar, {
          headers: { 'content-length': String(256 * 1024 * 1024 + 1) },
        });
      if (failure === 'broken-stream')
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('truncated body'));
            },
          }),
        );
      return new Response(jar);
    });
    await expect(install()).rejects.toThrow(
      'Could not install Managed runtime',
    );
    expect(await readdir(path.dirname(directory))).toEqual([]);
  });

  it('bounds both mirror attempts and cleans up when the download times out', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    fetchMock.mockImplementation(async (_url, options) => {
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(options?.headers).toEqual({
        'User-Agent': `qwen-code/${version}`,
      });
      throw new DOMException('fixture timeout', 'TimeoutError');
    });
    await expect(install()).rejects.toThrow('fixture timeout');
    expect(timeout.mock.calls).toEqual([[300_000], [300_000]]);
    expect(await readdir(path.dirname(directory))).toEqual([]);
  });

  it('reports unpublished release artifacts clearly without source-checkout prompts by default', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('aliyuncs.com')
        ? new Response('', { status: 403 })
        : new Response('', { status: 404 }),
    );
    const err = await install().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ManagedLocalDownloadError);
    const downloadErr = err as ManagedLocalDownloadError;
    expect(downloadErr.category).toBe('unpublished');
    expect(downloadErr.message).toMatch(
      /not published yet.*HTTP 403.*HTTP 404.*Wait a few minutes and retry, upgrade to a newer Qwen Code release, or downgrade to the previous CLI version/u,
    );
    expect(downloadErr.message).not.toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
    expect(downloadErr.message).not.toContain('dev:managed-local');
  });

  it('appends source-checkout guidance only when devMode is enabled', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const err = await installManagedLocalRuntime(version, target, directory, {
      devMode: true,
    }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ManagedLocalDownloadError);
    expect((err as Error).message).toContain('npm run dev:managed-local');
    expect((err as Error).message).toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
  });

  it('does not claim a release is unpublished when both mirrors return HTTP 403', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 403 }));
    const err = await install().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ManagedLocalDownloadError);
    const downloadErr = err as ManagedLocalDownloadError;
    expect(downloadErr.category).toBe('network');
    expect(downloadErr.message).toContain(
      `Could not install Managed runtime v${version} (${target})`,
    );
    expect(downloadErr.message).not.toContain('not published yet');
    expect(downloadErr.message).toMatch(
      /HTTP 403.*proxy\/firewall|rate limit/i,
    );
    expect(downloadErr.message).toContain('Check your network/proxy settings');
    expect(downloadErr.message).not.toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
    expect(downloadErr.message).not.toContain('dev:managed-local');
  });

  it('distinguishes network failures from unpublished releases with end-user guidance', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const err = await install().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ManagedLocalDownloadError);
    const downloadErr = err as ManagedLocalDownloadError;
    expect(downloadErr.category).toBe('network');
    expect(downloadErr.message).toMatch(
      /due to a network or mirror error.*Check your internet connection, proxy\/firewall settings/u,
    );
    expect(downloadErr.message).not.toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
    expect(downloadErr.message).not.toContain('dev:managed-local');
  });

  it('reports mixed 404 and network errors without misclassifying either', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('aliyuncs.com')) {
        return new Response('', { status: 404 });
      }
      throw new TypeError('connect ECONNREFUSED');
    });
    const err = await install().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ManagedLocalDownloadError);
    const downloadErr = err as ManagedLocalDownloadError;
    expect(downloadErr.category).toBe('mixed-not-found-network');
    expect(downloadErr.message).toMatch(
      /not found on one mirror while another mirror failed with a network error.*upgrade\/downgrade Qwen Code if v0\.25\.4-preview\.1 has no published Managed runtime artifacts\.$/u,
    );
    expect(downloadErr.message).not.toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
  });

  it('reports mixed OSS 403 and GitHub network errors without claiming 403 means not found', async () => {
    fetchMock.mockImplementation(async (url) => {
      if (String(url).includes('aliyuncs.com')) {
        return new Response('', { status: 403 });
      }
      throw new TypeError('connect ECONNREFUSED');
    });
    const err = await install().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ManagedLocalDownloadError);
    const downloadErr = err as ManagedLocalDownloadError;
    expect(downloadErr.category).toBe('network');
    expect(downloadErr.message).not.toContain('not found on one mirror');
    expect(downloadErr.message).toContain('HTTP 403');
    expect(downloadErr.message).toContain('Check your network/proxy settings');
    expect(downloadErr.message).not.toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
  });

  it('reports local filesystem write failures as local errors rather than network errors', async () => {
    fetchMock.mockImplementation(async (url) => {
      // Plant a directory at the temporary checksum destination so createWriteStream fails with a real local FS error (works even as root).
      const parent = path.dirname(directory);
      const entries = await readdir(parent);
      const tempDir = entries.find((entry) =>
        entry.startsWith(`.${target}-download-`),
      );
      if (tempDir) {
        await mkdir(path.join(parent, tempDir, 'checksum'), {
          recursive: true,
        });
      }
      return response(String(url));
    });
    const err = await install().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ManagedLocalDownloadError);
    const downloadErr = err as ManagedLocalDownloadError;
    expect(downloadErr.category).toBe('filesystem');
    expect(downloadErr.message).toContain(
      `Could not install Managed runtime v${version} (${target})`,
    );
    expect(downloadErr.message).toContain('local filesystem error');
    expect(downloadErr.message).toContain(
      'free disk space and directory permissions',
    );
    expect(downloadErr.message).not.toContain('network or mirror error');
    expect(downloadErr.message).not.toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
  });

  it('classifies checksum verification errors distinctly from unpublished or network errors', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).endsWith('.sha256')
        ? new Response(`${'0'.repeat(64)}  ${name}\n`)
        : response(String(url)),
    );
    const err = await install().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ManagedLocalDownloadError);
    const downloadErr = err as ManagedLocalDownloadError;
    expect(downloadErr.category).toBe('verification');
    expect(downloadErr.message).toMatch(
      /downloaded artifacts failed integrity verification.*Server checksum mismatch.*No partial runtime was installed/u,
    );
    expect(downloadErr.message).not.toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
    expect(downloadErr.message).not.toContain('dev:managed-local');
  });

  it('uses pinned expectedServerSha256 as trust root without fetching remote .sha256 and rejects tampered JARs', async () => {
    await installManagedLocalRuntime(version, target, directory, {
      cliVersion: '0.26.0',
      protocolVersion: 2,
      expectedServerSha256: digest,
    });
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v${version}/${name}`,
    ]);
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
      'User-Agent': 'qwen-code/0.26.0',
    });
    expect(
      JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8')),
    ).toEqual({
      schemaVersion: 1,
      cliVersion: version,
      runtimeVersion: version,
      protocolVersion: 2,
      target,
      javaMajor: 21,
      javaSource: 'system',
      serverSha256: digest,
    });

    const tamperedDir = path.join(root, 'tampered', target);
    const tamperedJar = Buffer.concat([
      Buffer.from('504b0304', 'hex'),
      Buffer.from('tampered bytes'),
    ]);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response(tamperedJar));
    const err = await installManagedLocalRuntime(version, target, tamperedDir, {
      cliVersion: '0.26.0',
      expectedServerSha256: digest,
    }).catch((error: unknown) => error);
    expect(err).toBeInstanceOf(ManagedLocalDownloadError);
    const downloadErr = err as ManagedLocalDownloadError;
    expect(downloadErr.category).toBe('verification');
    expect(downloadErr.message).toContain(
      `v${version} (required by CLI v0.26.0, ${target})`,
    );
    expect(downloadErr.message).toContain('Pinned server checksum mismatch');
    expect(await readdir(path.dirname(tamperedDir))).toEqual([]);
  });

  it('refuses invalid expectedServerSha256 or protocolVersion before touching filesystem or network', async () => {
    await expect(
      installManagedLocalRuntime(version, target, directory, {
        expectedServerSha256: 'not-a-sha256',
      }),
    ).rejects.toThrow(/64-character lowercase hex SHA-256/u);
    await expect(
      installManagedLocalRuntime(version, target, directory, {
        protocolVersion: 0,
      }),
    ).rejects.toThrow(/positive integer protocolVersion/u);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await readdir(root)).toEqual([]);
  });

  it.each(['../escape', 'latest', 'v0.25.3', '0.25.3/escape'])(
    'refuses unsafe or unversioned release %s before filesystem or network changes',
    async (invalid) => {
      await expect(
        installManagedLocalRuntime(invalid, target, directory),
      ).rejects.toThrow('release version');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await readdir(root)).toEqual([]);
    },
  );

  it('classifies mid-body HTTP disconnects as network errors (both unpinned and pinned) and tries the second mirror', async () => {
    const partialBody = Buffer.concat([
      Buffer.from('504b0304', 'hex'),
      Buffer.alloc(10 * 1024, 0x41),
    ]);
    const truncatingServer = http.createServer((req, res) => {
      if (req.url?.endsWith('.sha256')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`${digest}  ${name}\n`);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/java-archive',
        'Content-Length': String(100 * 1024),
      });
      res.write(partialBody, () => {
        req.socket.destroy();
      });
    });
    await new Promise<void>((resolve) =>
      truncatingServer.listen(0, '127.0.0.1', resolve),
    );
    const addr = truncatingServer.address();
    if (!addr || typeof addr === 'string') {
      truncatingServer.close();
      throw new Error('Failed to bind local HTTP server');
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const realFetch = globalThis.fetch;
    // Use real Node fetch against the local truncating HTTP server.
    vi.unstubAllGlobals();
    const nativeFetch = globalThis.fetch;
    try {
      // 1. First mirror disconnects mid-body, second mirror succeeds (unpinned).
      const requestedHosts: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const host = new URL(url).hostname;
          requestedHosts.push(
            `${host}:${url.endsWith('.sha256') ? 'sha' : 'jar'}`,
          );
          if (host === 'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com') {
            return nativeFetch(`${baseUrl}/${path.basename(url)}`, init);
          }
          return response(url);
        }),
      );
      await install();
      expect(requestedHosts).toEqual([
        'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com:sha',
        'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com:jar',
        'github.com:sha',
        'github.com:jar',
      ]);
      expect(await readFile(path.join(directory, 'server.jar'))).toEqual(jar);

      // 2. Both mirrors disconnect mid-body (both unpinned and pinned) -> network, not filesystem.
      for (const pinned of [false, true]) {
        const bothBrokenDir = path.join(
          root,
          pinned ? 'both-broken-pinned' : 'both-broken-unpinned',
          target,
        );
        const hostsTried: string[] = [];
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            hostsTried.push(new URL(url).hostname);
            return nativeFetch(`${baseUrl}/${path.basename(url)}`, init);
          }),
        );
        const err = await installManagedLocalRuntime(
          version,
          target,
          bothBrokenDir,
          pinned ? { expectedServerSha256: digest } : undefined,
        ).catch((error: unknown) => error);
        expect(err).toBeInstanceOf(ManagedLocalDownloadError);
        const downloadErr = err as ManagedLocalDownloadError;
        expect(downloadErr.category).toBe('network');
        expect(downloadErr.message).not.toContain('local filesystem error');
        expect(new Set(hostsTried)).toEqual(
          new Set([
            'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com',
            'github.com',
          ]),
        );
      }
    } finally {
      vi.stubGlobal('fetch', realFetch);
      await new Promise<void>((resolve) =>
        truncatingServer.close(() => resolve()),
      );
    }
  });
});
