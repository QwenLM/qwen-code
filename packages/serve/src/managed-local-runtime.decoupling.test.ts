/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import http from 'node:http';
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServeHost, setServeHost } from './host.js';

const stderrLines = vi.hoisted(() => [] as string[]);

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn((line: string) => {
    stderrLines.push(line);
  }),
  writeStdoutLine: vi.fn(),
}));

import {
  parseBundledManagedRuntimeManifest,
  readManagedLocalRuntimeMetadata,
  resolveManagedLocalRuntime,
} from './managed-local-runtime.js';
import { ManagedLocalDownloadError } from './managed-local-download.js';

describe.skipIf(process.platform === 'win32')(
  'Managed runtime version decoupling, pinned SHA-256, and compatible fallback',
  () => {
    const target = `${process.platform}-${process.arch}`;
    let directory: string;
    let cliEntry: string;
    let javaHome: string;
    let javaBin: string;
    let savedDevEnv: string | undefined;

    beforeEach(async () => {
      stderrLines.length = 0;
      savedDevEnv = process.env['DEV'];
      delete process.env['DEV'];
      directory = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'managed-runtime-decouple-')),
      );
      cliEntry = path.join(directory, 'cli.js');
      await writeFile(cliEntry, '');
      javaHome = path.join(directory, 'jdk-21');
      javaBin = path.join(javaHome, 'bin', 'java');
      await mkdir(path.dirname(javaBin), { recursive: true });
      await writeFile(javaBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      await writeFile(
        path.join(javaHome, 'release'),
        'JAVA_VERSION="21.0.12"\n',
        'utf8',
      );
      vi.stubEnv('QWEN_HOME', path.join(directory, 'home'));
      vi.stubEnv('JAVA_HOME', javaHome);
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', undefined);
      vi.stubEnv('QWEN_MANAGED_LOCAL_STRICT_RUNTIME', undefined);
    });

    afterEach(async () => {
      resetServeHost();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      if (savedDevEnv === undefined) {
        delete process.env['DEV'];
      } else {
        process.env['DEV'] = savedDevEnv;
      }
      await rm(directory, { recursive: true, force: true });
    });

    const sha256 = (bytes: Buffer | string) =>
      createHash('sha256').update(bytes).digest('hex');

    const makeJar = (label: string) =>
      Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.from(label)]);

    const installCachedRuntime = async (opts: {
      version: string;
      jarBytes: Buffer;
      protocolVersion?: number;
      omitProtocolVersion?: boolean;
      manifestSha256Override?: string;
      javaSource?: 'system' | 'bundled';
    }) => {
      const dest = path.join(
        directory,
        'home',
        'managed-runtime',
        opts.version,
        target,
      );
      await mkdir(dest, { recursive: true });
      await writeFile(path.join(dest, 'server.jar'), opts.jarBytes, {
        mode: 0o600,
      });
      if (opts.javaSource === 'bundled') {
        await mkdir(path.join(dest, 'jre', 'bin'), { recursive: true });
        await writeFile(
          path.join(dest, 'jre', 'bin', 'java'),
          '#!/bin/sh\nexit 0\n',
          { mode: 0o755 },
        );
        await writeFile(
          path.join(dest, 'jre', 'release'),
          'JAVA_VERSION="21.0.12"\n',
          'utf8',
        );
      }
      const manifestObj: Record<string, unknown> = {
        schemaVersion: 1,
        cliVersion: opts.version,
        runtimeVersion: opts.version,
        target,
        javaMajor: 21,
        javaSource: opts.javaSource ?? 'system',
        serverSha256: opts.manifestSha256Override ?? sha256(opts.jarBytes),
      };
      if (!opts.omitProtocolVersion) {
        manifestObj['protocolVersion'] = opts.protocolVersion ?? 1;
      }
      await writeFile(
        path.join(dest, 'manifest.json'),
        JSON.stringify(manifestObj, null, 2),
        { mode: 0o600 },
      );
      return dest;
    };

    it('parses unpinned and pinned embedded manifests and fails closed on invalid manifests', () => {
      expect(
        parseBundledManagedRuntimeManifest(
          {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: null,
            serverSha256: null,
          },
          '0.30.10',
        ),
      ).toEqual({
        cliVersion: '0.30.10',
        runtimeVersion: '0.30.10',
        protocolVersion: 1,
      });

      const digest = 'a'.repeat(64);
      expect(
        parseBundledManagedRuntimeManifest(
          {
            schemaVersion: 1,
            protocolVersion: 2,
            runtimeVersion: '0.30.9',
            serverSha256: digest,
          },
          '0.30.12',
        ),
      ).toEqual({
        cliVersion: '0.30.12',
        runtimeVersion: '0.30.9',
        protocolVersion: 2,
        pinnedServerSha256: digest,
      });

      // Pinning serverSha256 without runtimeVersion must fail closed.
      expect(() =>
        parseBundledManagedRuntimeManifest(
          {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: null,
            serverSha256: digest,
          },
          '0.30.10',
        ),
      ).toThrow(/cannot pin serverSha256 without pinning runtimeVersion/u);

      for (const bad of [
        null,
        { schemaVersion: 2, protocolVersion: 1 },
        { schemaVersion: 1, protocolVersion: 0 },
        {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: '../escape',
          serverSha256: null,
        },
        {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: '0.30.9',
          serverSha256: 'not-hex',
        },
      ]) {
        expect(() =>
          parseBundledManagedRuntimeManifest(bad, '0.30.10'),
        ).toThrow(/embedded Managed runtime manifest/iu);
      }
    });

    it('reuses the same cached runtimeVersion across pure TS CLI releases without re-downloading', async () => {
      const jar = makeJar('runtime-0.30.9');
      const digest = sha256(jar);
      const pinnedManifest = {
        schemaVersion: 1,
        protocolVersion: 1,
        runtimeVersion: '0.30.9',
        serverSha256: digest,
      };
      const fetchMock = vi.fn(async (_url: string) => new Response(jar));
      vi.stubGlobal('fetch', fetchMock);

      // First CLI version 0.30.10 downloads runtime 0.30.9 directly with pinned SHA-256 (no .sha256 fetch).
      setServeHost({ getVersion: async () => '0.30.10' });
      const first = await resolveManagedLocalRuntime(cliEntry, undefined, {
        bundledManifest: pinnedManifest,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        'https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/releases/qwen-code/v0.30.9/qwen-managed-agent-server-0.30.9.jar',
      );
      expect(first.runtimeVersion).toBe('0.30.9');
      expect(first.protocolVersion).toBe(1);
      expect(first.serverSha256).toBe(digest);
      expect(first.requiresIsolatedDatabase).toBeUndefined();
      const explicit = await resolveManagedLocalRuntime(
        cliEntry,
        path.dirname(first.serverJar),
        { bundledManifest: { ...pinnedManifest, serverSha256: null } },
      );
      expect(explicit.requiresIsolatedDatabase).toBe(true);
      expect(first.serverJar).toBe(
        path.join(
          directory,
          'home',
          'managed-runtime',
          '0.30.9',
          target,
          'server.jar',
        ),
      );

      // Next TS-only CLI release 0.30.11 pins the same runtime 0.30.9 and reuses it offline.
      setServeHost({ getVersion: async () => '0.30.11' });
      fetchMock.mockRejectedValue(new TypeError('offline'));
      const second = await resolveManagedLocalRuntime(cliEntry, undefined, {
        bundledManifest: pinnedManifest,
      });
      expect(second).toEqual(first);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const meta = await readManagedLocalRuntimeMetadata(second);
      expect(meta.runtimeVersion).toBe('0.30.9');
      expect(meta.protocolVersion).toBe(1);
      expect(meta.serverSha256Prefix).toBe(digest.slice(0, 12));
    });

    it('rejects tampered installed JAR even when local manifest.json is rewritten to match, when serverSha256 is pinned', async () => {
      const trustedJar = makeJar('trusted-0.30.9');
      const trustedDigest = sha256(trustedJar);
      const tamperedJar = makeJar('tampered-0.30.9');

      // Plant a self-consistent but tampered cache at the pinned target.
      await installCachedRuntime({
        version: '0.30.9',
        jarBytes: tamperedJar,
      });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      setServeHost({ getVersion: async () => '0.30.10' });

      await expect(
        resolveManagedLocalRuntime(cliEntry, undefined, {
          bundledManifest: {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: '0.30.9',
            serverSha256: trustedDigest,
          },
        }),
      ).rejects.toThrow(/Pinned server checksum mismatch/u);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('falls back explicitly to the newest verified same-protocol local cache when mirrors are unpublished or unreachable', async () => {
      const jarOld = makeJar('runtime-0.30.8');
      const jarNew = makeJar('runtime-0.30.9');
      await installCachedRuntime({
        version: '0.30.8',
        jarBytes: jarOld,
        protocolVersion: 1,
      });
      // Legacy 0.30.9 cache without explicit protocolVersion field defaults to protocolVersion 1.
      const expectedDir = await installCachedRuntime({
        version: '0.30.9',
        jarBytes: jarNew,
        omitProtocolVersion: true,
      });

      const fetchMock = vi.fn(async (url: string) =>
        String(url).includes('aliyuncs.com')
          ? new Response('', { status: 403 })
          : new Response('', { status: 404 }),
      );
      vi.stubGlobal('fetch', fetchMock);
      setServeHost({ getVersion: async () => '0.30.10' });

      const resolved = await resolveManagedLocalRuntime(cliEntry, undefined, {
        bundledManifest: {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: null,
          serverSha256: null,
        },
      });
      expect(resolved.runtimeVersion).toBe('0.30.9');
      expect(resolved.protocolVersion).toBe(1);
      expect(resolved.source).toBe('fallback');
      expect(resolved.serverJar).toBe(path.join(expectedDir, 'server.jar'));
      expect(resolved.serverSha256).toBe(sha256(jarNew));
      expect(resolved.fallbackFrom).toMatchObject({
        requestedVersion: '0.30.10',
        reason: 'unpublished',
      });
      expect(
        stderrLines.some((line) =>
          /Warning: Managed runtime v0\.30\.10 is currently unavailable \(unpublished\); using verified local cached runtime v0\.30\.9 \(protocolVersion=1\)/u.test(
            line,
          ),
        ),
      ).toBe(true);
    });

    it('reuses a cached bundled JRE without system Java when cacheOnly fallback is requested', async () => {
      const jarOld = makeJar('runtime-0.30.8-bundled');
      const expectedDir = await installCachedRuntime({
        version: '0.30.8',
        jarBytes: jarOld,
        javaSource: 'bundled',
      });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      vi.stubEnv('JAVA_HOME', path.join(directory, 'missing-jdk'));
      setServeHost({ getVersion: async () => '0.30.10' });

      const resolved = await resolveManagedLocalRuntime(cliEntry, undefined, {
        bundledManifest: {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: null,
          serverSha256: null,
        },
        preferBundledCacheFallback: true,
        cacheOnly: true,
      });
      expect(resolved).toMatchObject({
        source: 'fallback',
        runtimeVersion: '0.30.8',
        serverJar: path.join(expectedDir, 'server.jar'),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not reuse bundled cache fallback when serverSha256 is pinned', async () => {
      await installCachedRuntime({
        version: '0.30.8',
        jarBytes: makeJar('runtime-0.30.8-pinned'),
        javaSource: 'bundled',
      });
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      setServeHost({ getVersion: async () => '0.30.10' });
      await expect(
        resolveManagedLocalRuntime(cliEntry, undefined, {
          bundledManifest: {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: '0.30.10',
            serverSha256: 'a'.repeat(64),
          },
          preferBundledCacheFallback: true,
          cacheOnly: true,
        }),
      ).rejects.toThrow('No compatible Managed runtime cache is available.');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('fails cacheOnly resolution without a verified cache before checking system Java', async () => {
      vi.stubEnv('JAVA_HOME', path.join(directory, 'missing-jdk'));
      setServeHost({ getVersion: async () => '0.30.10' });
      await expect(
        resolveManagedLocalRuntime(cliEntry, undefined, {
          bundledManifest: {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: null,
            serverSha256: null,
          },
          preferBundledCacheFallback: true,
          cacheOnly: true,
        }),
      ).rejects.toThrow('No compatible Managed runtime cache is available.');
    });

    it('skips corrupt newer cached runtime and falls back to the next valid same-protocol cached runtime', async () => {
      const goodJar = makeJar('runtime-0.30.8-good');
      const badJar = makeJar('runtime-0.30.9-corrupt');
      const goodDir = await installCachedRuntime({
        version: '0.30.8',
        jarBytes: goodJar,
        protocolVersion: 1,
      });
      await installCachedRuntime({
        version: '0.30.9',
        jarBytes: badJar,
        protocolVersion: 1,
        manifestSha256Override: '0'.repeat(64),
      });

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('fetch failed');
        }),
      );
      setServeHost({ getVersion: async () => '0.30.10' });

      const resolved = await resolveManagedLocalRuntime(cliEntry, undefined, {
        bundledManifest: {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: null,
          serverSha256: null,
        },
      });
      expect(resolved.runtimeVersion).toBe('0.30.8');
      expect(resolved.source).toBe('fallback');
      expect(resolved.serverJar).toBe(path.join(goodDir, 'server.jar'));
      expect(resolved.fallbackFrom?.reason).toBe('network');
    });

    it('fails closed when local caches have an incompatible protocolVersion or are symlinks', async () => {
      const oldProtoJar = makeJar('runtime-0.30.9-proto1');
      await installCachedRuntime({
        version: '0.30.9',
        jarBytes: oldProtoJar,
        protocolVersion: 1,
      });
      // Legacy manifest without protocolVersion defaults to 1, also incompatible with required 2.
      await installCachedRuntime({
        version: '0.30.8',
        jarBytes: makeJar('runtime-0.30.8-legacy'),
        omitProtocolVersion: true,
      });
      // Plant a symlinked version directory that must be rejected.
      const externalTarget = path.join(directory, 'outside-runtime');
      await mkdir(path.join(externalTarget, target), { recursive: true });
      await symlink(
        externalTarget,
        path.join(directory, 'home', 'managed-runtime', '0.30.99'),
      );

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('', { status: 404 })),
      );
      setServeHost({ getVersion: async () => '0.31.0' });

      const err = await resolveManagedLocalRuntime(cliEntry, undefined, {
        bundledManifest: {
          schemaVersion: 1,
          protocolVersion: 2,
          runtimeVersion: null,
          serverSha256: null,
        },
      }).catch((error: unknown) => error);
      expect(err).toBeInstanceOf(ManagedLocalDownloadError);
      const message = (err as Error).message;
      expect(message).toContain(
        'No compatible local cached runtime could be reused',
      );
      expect(message).toContain(
        'protocolVersion 1, but this CLI requires protocolVersion 2',
      );
      expect(message).not.toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
      expect(message).not.toContain('dev:managed-local');
    });

    it('never falls back on download verification failure or when QWEN_MANAGED_LOCAL_STRICT_RUNTIME=1', async () => {
      const validJar = makeJar('runtime-0.30.9-valid');
      await installCachedRuntime({
        version: '0.30.9',
        jarBytes: validJar,
        protocolVersion: 1,
      });
      setServeHost({ getVersion: async () => '0.30.10' });

      // 1. Download verification failure must fail closed even with a valid cache.
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          String(url).endsWith('.sha256')
            ? new Response(
                `${'0'.repeat(64)}  qwen-managed-agent-server-0.30.10.jar\n`,
              )
            : new Response(makeJar('tampered-download')),
        ),
      );
      await expect(
        resolveManagedLocalRuntime(cliEntry, undefined, {
          bundledManifest: {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: null,
            serverSha256: null,
          },
        }),
      ).rejects.toThrow(/failed integrity verification/u);

      // 2. Strict mode refuses fallback even for unpublished mirrors, while explaining how to opt back in.
      vi.stubEnv('QWEN_MANAGED_LOCAL_STRICT_RUNTIME', '1');
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('', { status: 404 })),
      );
      await expect(
        resolveManagedLocalRuntime(cliEntry, undefined, {
          bundledManifest: {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: null,
            serverSha256: null,
          },
        }),
      ).rejects.toThrow(
        /fallback is disabled by QWEN_MANAGED_LOCAL_STRICT_RUNTIME/u,
      );
    });

    it('keeps bundled colocated runtime error free of source-checkout commands by default', async () => {
      const colocated = path.join(directory, 'managed-runtime');
      await mkdir(colocated, { recursive: true });
      await chmod(colocated, 0o700);
      setServeHost({ getVersion: async () => '0.30.10' });

      const err = await resolveManagedLocalRuntime(cliEntry).catch(
        (error: unknown) => error,
      );
      expect(err).toBeInstanceOf(Error);
      const message = (err as Error).message;
      expect(message).toContain(
        'Bundled Managed runtime is missing or invalid',
      );
      expect(message).toContain('Reinstall Qwen Code');
      expect(message).not.toContain('QWEN_MANAGED_LOCAL_RUNTIME_DIR');
      expect(message).not.toContain('dev:managed-local');
    });

    it('rejects a symlinked parent version directory for the installed target runtime', async () => {
      const outside = path.join(directory, 'outside-v0309');
      const outsideTarget = path.join(outside, target);
      const jar = makeJar('symlinked-parent');
      await mkdir(outsideTarget, { recursive: true });
      await writeFile(path.join(outsideTarget, 'server.jar'), jar, {
        mode: 0o600,
      });
      await writeFile(
        path.join(outsideTarget, 'manifest.json'),
        JSON.stringify({
          schemaVersion: 1,
          cliVersion: '0.30.9',
          runtimeVersion: '0.30.9',
          protocolVersion: 1,
          target,
          javaMajor: 21,
          javaSource: 'system',
          serverSha256: sha256(jar),
        }),
        { mode: 0o600 },
      );
      const runtimeRoot = path.join(directory, 'home', 'managed-runtime');
      await mkdir(runtimeRoot, { recursive: true });
      await symlink(outside, path.join(runtimeRoot, '0.30.9'));
      setServeHost({ getVersion: async () => '0.30.9' });

      await expect(resolveManagedLocalRuntime(cliEntry)).rejects.toThrow(
        /must not be a symbolic link/u,
      );
    });

    it('reports symlinked manifest.json with a symlink-specific verification error on the installed path', async () => {
      const installedDir = path.join(
        directory,
        'home',
        'managed-runtime',
        '0.30.9',
        target,
      );
      await mkdir(installedDir, { recursive: true });
      const externalManifest = path.join(directory, 'external-manifest.json');
      const jar = makeJar('symlinked-manifest');
      await writeFile(path.join(installedDir, 'server.jar'), jar, {
        mode: 0o600,
      });
      await writeFile(
        externalManifest,
        JSON.stringify({
          schemaVersion: 1,
          cliVersion: '0.30.9',
          runtimeVersion: '0.30.9',
          protocolVersion: 1,
          target,
          javaMajor: 21,
          javaSource: 'system',
          serverSha256: sha256(jar),
        }),
        { mode: 0o600 },
      );
      await symlink(externalManifest, path.join(installedDir, 'manifest.json'));
      setServeHost({ getVersion: async () => '0.30.9' });

      await expect(resolveManagedLocalRuntime(cliEntry)).rejects.toThrow(
        /manifest\.json must not be a symbolic link/u,
      );
    });

    it('excludes cached runtimes newer than target and prefers stable caches for stable targets', async () => {
      const jar0309 = makeJar('runtime-0.30.9-stable');
      const jar03010Rc1 = makeJar('runtime-0.30.10-rc.1');
      const jar0310Rc1 = makeJar('runtime-0.31.0-rc.1-future');
      await installCachedRuntime({
        version: '0.30.9',
        jarBytes: jar0309,
        protocolVersion: 1,
      });
      await installCachedRuntime({
        version: '0.30.10-rc.1',
        jarBytes: jar03010Rc1,
        protocolVersion: 1,
      });
      await installCachedRuntime({
        version: '0.31.0-rc.1',
        jarBytes: jar0310Rc1,
        protocolVersion: 1,
      });

      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('', { status: 404 })),
      );
      setServeHost({ getVersion: async () => '0.30.10' });

      // For stable target 0.30.10, exclude future 0.31.0-rc.1 and prefer stable 0.30.9 over 0.30.10-rc.1.
      const resolvedStable = await resolveManagedLocalRuntime(
        cliEntry,
        undefined,
        {
          bundledManifest: {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: null,
            serverSha256: null,
          },
        },
      );
      expect(resolvedStable.runtimeVersion).toBe('0.30.9');

      // For prerelease target 0.30.10-rc.2, exclude newer 0.31.0-rc.1 and choose 0.30.10-rc.1 over 0.30.9.
      setServeHost({ getVersion: async () => '0.30.10-rc.2' });
      const resolvedPre = await resolveManagedLocalRuntime(
        cliEntry,
        undefined,
        {
          bundledManifest: {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: null,
            serverSha256: null,
          },
        },
      );
      expect(resolvedPre.runtimeVersion).toBe('0.30.10-rc.1');

      // If only a newer cached runtime exists, fail closed instead of forward-migrating local storage.
      await rm(path.join(directory, 'home', 'managed-runtime', '0.30.9'), {
        recursive: true,
        force: true,
      });
      await rm(
        path.join(directory, 'home', 'managed-runtime', '0.30.10-rc.1'),
        { recursive: true, force: true },
      );
      setServeHost({ getVersion: async () => '0.30.10' });
      await expect(
        resolveManagedLocalRuntime(cliEntry, undefined, {
          bundledManifest: {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: null,
            serverSha256: null,
          },
        }),
      ).rejects.toThrow(/newer than target v0\.30\.10/u);
    });

    it('falls back to a verified compatible cache when both mirrors disconnect mid-body', async () => {
      const cachedJar = makeJar('cached-0.30.9-fallback');
      const cachedDir = await installCachedRuntime({
        version: '0.30.9',
        jarBytes: cachedJar,
        protocolVersion: 1,
      });
      const partialBody = Buffer.concat([
        Buffer.from('504b0304', 'hex'),
        Buffer.alloc(10 * 1024, 0x42),
      ]);
      const expectedTargetJar = makeJar('target-0.30.10');
      const targetDigest = sha256(expectedTargetJar);
      const server = http.createServer((req, res) => {
        if (req.url?.endsWith('.sha256')) {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(`${targetDigest}  qwen-managed-agent-server-0.30.10.jar\n`);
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
        server.listen(0, '127.0.0.1', resolve),
      );
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        throw new Error('Failed to bind local HTTP server');
      }
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const nativeFetch = globalThis.fetch;
      try {
        vi.stubGlobal(
          'fetch',
          vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input);
            return nativeFetch(`${baseUrl}/${path.basename(url)}`, init);
          }),
        );
        setServeHost({ getVersion: async () => '0.30.10' });
        // Unpinned manifest falls back cleanly on mid-body disconnect (classified as network).
        const resolved = await resolveManagedLocalRuntime(cliEntry, undefined, {
          bundledManifest: {
            schemaVersion: 1,
            protocolVersion: 1,
            runtimeVersion: null,
            serverSha256: null,
          },
        });
        expect(resolved.runtimeVersion).toBe('0.30.9');
        expect(resolved.serverJar).toBe(path.join(cachedDir, 'server.jar'));
        expect(resolved.fallbackFrom?.reason).toBe('network');

        // Pinned serverSha256 trust root must NEVER be bypassed by falling back to an unpinned cache (offline, unpublished, or mid-body disconnect).
        const pinnedManifest = {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: '0.30.10',
          serverSha256: targetDigest,
        };
        await expect(
          resolveManagedLocalRuntime(cliEntry, undefined, {
            bundledManifest: pinnedManifest,
          }),
        ).rejects.toThrow(
          /Compatible cache fallback is disabled because this CLI pins serverSha256/u,
        );
        vi.stubGlobal(
          'fetch',
          vi.fn(async (url: string) =>
            String(url).includes('aliyuncs.com')
              ? new Response('', { status: 403 })
              : new Response('', { status: 404 }),
          ),
        );
        await expect(
          resolveManagedLocalRuntime(cliEntry, undefined, {
            bundledManifest: pinnedManifest,
          }),
        ).rejects.toThrow(
          /Compatible cache fallback is disabled because this CLI pins serverSha256/u,
        );
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => {
            throw new TypeError('fetch failed');
          }),
        );
        await expect(
          resolveManagedLocalRuntime(cliEntry, undefined, {
            bundledManifest: pinnedManifest,
          }),
        ).rejects.toThrow(
          /Compatible cache fallback is disabled because this CLI pins serverSha256/u,
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  },
);
