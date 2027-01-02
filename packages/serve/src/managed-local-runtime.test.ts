/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetServeHost, setServeHost } from './host.js';
import {
  readManagedLocalRuntimeMetadata,
  resolveManagedLocalRuntime,
} from './managed-local-runtime.js';

describe.skipIf(process.platform === 'win32')(
  'Managed local packaged runtime',
  () => {
    let directory: string;
    let manifest: Record<string, unknown>;
    beforeEach(async () => {
      setServeHost({ getVersion: async () => '0.25.3' });
      directory = await realpath(
        await mkdtemp(path.join(os.tmpdir(), 'managed-local-runtime-')),
      );
      vi.stubEnv('QWEN_HOME', path.join(directory, 'home'));
      vi.stubEnv(
        'QWEN_CODE_SYSTEM_SETTINGS_PATH',
        path.join(directory, 'system', 'settings.json'),
      );
      vi.stubEnv(
        'QWEN_CODE_SYSTEM_DEFAULTS_PATH',
        path.join(directory, 'system', 'system-defaults.json'),
      );
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', undefined);
      vi.stubEnv('JAVA_HOME', undefined);
      const jar = Buffer.from('test server bytes');
      await mkdir(path.join(directory, 'jre', 'bin'), { recursive: true });
      await writeFile(path.join(directory, 'cli.js'), '');
      await writeFile(path.join(directory, 'server.jar'), jar);
      await writeFile(
        path.join(directory, 'jre', 'release'),
        'JAVA_VERSION="21.0.12"\n',
      );
      await writeFile(
        path.join(directory, 'jre', 'bin', 'java'),
        '#!/bin/sh\nexit 0\n',
      );
      await chmod(path.join(directory, 'jre', 'bin', 'java'), 0o755);
      manifest = {
        schemaVersion: 1,
        cliVersion: '0.25.3',
        target: `${process.platform}-${process.arch}`,
        javaMajor: 21,
        serverSha256: createHash('sha256').update(jar).digest('hex'),
      };
      await save();
    });
    afterEach(async () => {
      resetServeHost();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    });
    const save = () =>
      writeFile(
        path.join(directory, 'manifest.json'),
        JSON.stringify(manifest),
      );
    const resolve = () =>
      resolveManagedLocalRuntime(path.join(directory, 'cli.js'), directory);
    const install = async (destination: string) => {
      await mkdir(destination, { recursive: true });
      for (const file of ['manifest.json', 'server.jar', 'jre']) {
        await cp(path.join(directory, file), path.join(destination, file), {
          recursive: true,
        });
      }
      return destination;
    };
    it('stages a bundled JRE and adopts only the authorized explicit directory', async () => {
      const { resolveManagedUpdate } = await import(
        './managed-local-update.js'
      );
      const source = await install(path.join(directory, 'external'));
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', source);
      const entry = path.join(directory, 'cli.js');
      const runtime = await resolveManagedLocalRuntime(entry);
      const plan = await resolveManagedUpdate(
        runtime,
        'bundled',
        directory,
        undefined,
      );
      expect(plan?.needsConsent).toBe(true);
      const jar = Buffer.from('PK\x03\x04new');
      const digest = createHash('sha256').update(jar).digest('hex');
      vi.stubGlobal(
        'fetch',
        async (url: string) =>
          new Response(
            String(url).endsWith('.sha256')
              ? `${digest}  qwen-managed-agent-server-0.25.4.jar`
              : jar,
          ),
      );
      const java = path.join(source, 'jre', 'bin', 'java');
      await writeFile(java, '#!/bin/sh\nexit 1\n');
      let verificationFailure: Error | undefined;
      await plan!
        .prepare({ runtimeVersion: '0.25.4' }, { consent: true })
        .catch((error) => {
          verificationFailure =
            error instanceof Error ? error : new Error(String(error));
        });
      expect(verificationFailure?.message).toContain(
        'runtime verification failed',
      );
      expect(verificationFailure?.message).not.toContain('github.com');
      await writeFile(
        java,
        '#!/bin/sh\necho java.specification.version = 21\n',
      );
      await writeFile(path.join(source, 'jre', 'shared.txt'), 'shared');
      await symlink('shared.txt', path.join(source, 'jre', 'link.txt'));
      const target = `${process.platform}-${process.arch}`;
      const marker = path.join(
        directory,
        'home',
        'managed-runtime',
        '0.25.4',
        target,
        '.adopted-runtime',
      );
      await plan!.prepare({ runtimeVersion: '0.25.4' }, { consent: true });
      const copiedLink = path.join(
        directory,
        'home',
        'managed-runtime',
        '0.25.4',
        target,
        'jre',
        'link.txt',
      );
      expect((await lstat(copiedLink)).isFile()).toBe(true);
      expect(await readFile(copiedLink, 'utf8')).toBe('shared');
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await resolveManagedLocalRuntime(entry)).serverJar).toBe(
        runtime.serverJar,
      );
      const adoption = await plan!.commit!({ runtimeVersion: '0.25.4' });
      expect(adoption?.adoptionMarker).toMatchObject({ previousContent: null });
      expect(await readFile(marker, 'utf8')).toBe(source);
      setServeHost({ getVersion: async () => '0.25.4' });
      const next = await resolveManagedLocalRuntime(entry);
      expect(next).toMatchObject({
        adopted: true,
        serverSha256: digest,
        source: 'explicit',
      });
      expect(next.java).toContain('0.25.4');
      await writeFile(next.serverJar, 'modified');
      await expect(
        plan!.recheck!({ runtimeVersion: '0.25.4' }),
      ).rejects.toThrow('checksum mismatch');
      await expect(
        resolveManagedLocalRuntime(entry, directory),
      ).rejects.toThrow();
      adoption!.rollback();
      await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    });
    it('reuses an adopted runtime when a newer CLI pins the same runtime version', async () => {
      const { resolveManagedUpdate } = await import(
        './managed-local-update.js'
      );
      const source = await install(path.join(directory, 'external'));
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', source);
      const entry = path.join(directory, 'cli.js');
      const runtimeVersion = '0.25.3';
      const bundledManifest = {
        schemaVersion: 1,
        protocolVersion: 1,
        runtimeVersion,
        serverSha256: manifest['serverSha256'],
      };
      const runtime = await resolveManagedLocalRuntime(entry, undefined, {
        bundledManifest,
      });
      const plan = await resolveManagedUpdate(
        runtime,
        'bundled',
        directory,
        undefined,
      );
      const sourceJar = await readFile(path.join(source, 'server.jar'));
      const jar = Buffer.from('PK\x03\x04reused');
      const digest = createHash('sha256').update(jar).digest('hex');
      vi.stubGlobal(
        'fetch',
        async (url: string) =>
          new Response(
            String(url).endsWith('.sha256')
              ? `${digest}  qwen-managed-agent-server-${runtimeVersion}.jar`
              : jar,
          ),
      );
      await writeFile(
        path.join(source, 'jre', 'bin', 'java'),
        '#!/bin/sh\necho java.specification.version = 21\n',
      );
      await plan!.prepare({ runtimeVersion }, { consent: true });
      expect(
        (await plan!.commit!({ runtimeVersion }))?.adoptionMarker,
      ).toMatchObject({ previousContent: null });
      setServeHost({ getVersion: async () => '0.25.4' });
      const next = await resolveManagedLocalRuntime(entry, undefined, {
        bundledManifest: { ...bundledManifest, serverSha256: digest },
      });
      expect(next).toMatchObject({
        adopted: true,
        serverSha256: digest,
        source: 'explicit',
        runtimeVersion,
      });
      expect(next.java).toContain(runtimeVersion);
      await expect(plan!.recheck!({ runtimeVersion })).resolves.toBeUndefined();
      const nextPlan = await resolveManagedUpdate(
        next,
        'bundled',
        directory,
        undefined,
      );
      expect(nextPlan?.needsConsent).toBe(false);
      await nextPlan!.recheck!({ runtimeVersion });

      const nextJar = Buffer.from('PK\x03\x04next');
      const nextDigest = createHash('sha256').update(nextJar).digest('hex');
      vi.stubGlobal(
        'fetch',
        async (url: string) =>
          new Response(
            String(url).endsWith('.sha256')
              ? `${nextDigest}  qwen-managed-agent-server-0.25.5.jar`
              : nextJar,
          ),
      );
      await nextPlan!.prepare({ runtimeVersion: '0.25.5' });
      await nextPlan!.commit!({ runtimeVersion: '0.25.5' });
      setServeHost({ getVersion: async () => '0.25.5' });
      const third = await resolveManagedLocalRuntime(entry, undefined, {
        bundledManifest: {
          schemaVersion: 1,
          protocolVersion: 1,
          runtimeVersion: '0.25.5',
          serverSha256: nextDigest,
        },
      });
      expect(third).toMatchObject({
        adopted: true,
        serverSha256: nextDigest,
        source: 'explicit',
        runtimeVersion: '0.25.5',
      });
      expect(third.java).toContain('0.25.5');
      expect(await readFile(path.join(source, 'server.jar'))).toEqual(
        sourceJar,
      );
    });
    it('re-binds an adopted cache with consent and restores the prior marker on rollback', async () => {
      const { resolveManagedUpdate } = await import(
        './managed-local-update.js'
      );
      const first = await install(path.join(directory, 'external-a'));
      const second = await install(path.join(directory, 'external-b'));
      const runtimeVersion = '0.25.3';
      const entry = path.join(directory, 'cli.js');
      const marker = path.join(
        directory,
        'home',
        'managed-runtime',
        runtimeVersion,
        `${process.platform}-${process.arch}`,
        '.adopted-runtime',
      );
      const jar = Buffer.from('PK\x03\x04rebind');
      const digest = createHash('sha256').update(jar).digest('hex');
      vi.stubGlobal(
        'fetch',
        async (url: string) =>
          new Response(
            String(url).endsWith('.sha256')
              ? `${digest}  qwen-managed-agent-server-${runtimeVersion}.jar`
              : jar,
          ),
      );
      for (const source of [first, second]) {
        await writeFile(
          path.join(source, 'jre', 'bin', 'java'),
          '#!/bin/sh\necho java.specification.version = 21\n',
        );
      }
      const bundledManifest = {
        schemaVersion: 1,
        protocolVersion: 1,
        runtimeVersion,
        serverSha256: digest,
      };
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', first);
      const planA = await resolveManagedUpdate(
        await resolveManagedLocalRuntime(entry, undefined, { bundledManifest }),
        'bundled',
        directory,
        undefined,
      );
      await planA!.prepare({ runtimeVersion }, { consent: true });
      await planA!.commit!({ runtimeVersion });
      expect(await readFile(marker, 'utf8')).toBe(first);

      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', second);
      const runtimeB = await resolveManagedLocalRuntime(entry, undefined, {
        bundledManifest,
      });
      expect(runtimeB).toMatchObject({ source: 'explicit' });
      expect(runtimeB.adopted).toBeUndefined();
      const planB = await resolveManagedUpdate(
        runtimeB,
        'bundled',
        directory,
        undefined,
      );
      expect(planB?.needsConsent).toBe(true);
      await planB!.prepare({ runtimeVersion }, { consent: true });
      const change = await planB!.commit!({ runtimeVersion });
      expect(change?.adoptionMarker).toMatchObject({
        content: second,
        previousContent: first,
      });
      expect(await readFile(marker, 'utf8')).toBe(second);
      change!.rollback();
      expect(await readFile(marker, 'utf8')).toBe(first);
    });
    it('keeps a failed conflict check from granting adoption to a prepared plan', async () => {
      const { resolveManagedUpdate } = await import(
        './managed-local-update.js'
      );
      const first = await install(path.join(directory, 'external-first'));
      const second = await install(path.join(directory, 'external-second'));
      const runtimeVersion = '0.25.3';
      const entry = path.join(directory, 'cli.js');
      const marker = path.join(
        directory,
        'home',
        'managed-runtime',
        runtimeVersion,
        `${process.platform}-${process.arch}`,
        '.adopted-runtime',
      );
      const jar = Buffer.from('PK\x03\x04conflict');
      const digest = createHash('sha256').update(jar).digest('hex');
      vi.stubGlobal(
        'fetch',
        async (url: string) =>
          new Response(
            String(url).endsWith('.sha256')
              ? `${digest}  qwen-managed-agent-server-${runtimeVersion}.jar`
              : jar,
          ),
      );
      await writeFile(
        path.join(first, 'jre', 'bin', 'java'),
        '#!/bin/sh\necho java.specification.version = 21\n',
      );
      const bundledManifest = {
        schemaVersion: 1,
        protocolVersion: 1,
        runtimeVersion,
        serverSha256: digest,
      };
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', first);
      const setup = await resolveManagedUpdate(
        await resolveManagedLocalRuntime(entry, undefined, { bundledManifest }),
        'bundled',
        directory,
        undefined,
      );
      await setup!.prepare({ runtimeVersion }, { consent: true });
      await setup!.commit!({ runtimeVersion });
      expect(await readFile(marker, 'utf8')).toBe(first);

      const adopted = await resolveManagedLocalRuntime(entry, undefined, {
        bundledManifest,
      });
      expect(adopted).toMatchObject({ adopted: true, source: 'explicit' });
      const plan = await resolveManagedUpdate(
        adopted,
        'bundled',
        directory,
        undefined,
      );
      expect(plan?.needsConsent).toBe(false);
      await writeFile(marker, second, { mode: 0o600 });
      await expect(plan!.recheck!({ runtimeVersion })).rejects.toThrow(
        'bound to a different path',
      );
      expect(plan?.needsConsent).toBe(true);
      await expect(plan!.recheck!({ runtimeVersion })).rejects.toThrow(
        'bound to a different path',
      );
      await expect(plan!.commit!({ runtimeVersion })).rejects.toThrow(
        'bound to a different path',
      );
      expect(await readFile(marker, 'utf8')).toBe(second);
      await plan!.prepare({ runtimeVersion }, { consent: true });
      const change = await plan!.commit!({ runtimeVersion });
      expect(change?.adoptionMarker).toMatchObject({
        content: first,
        previousContent: second,
      });
      expect(await readFile(marker, 'utf8')).toBe(first);
    });
    it('keeps updates available when QWEN_HOME reaches an adopted cache through a symlink', async () => {
      const { resolveManagedUpdate } = await import(
        './managed-local-update.js'
      );
      const source = await install(path.join(directory, 'external'));
      await mkdir(path.join(directory, 'home'));
      await symlink(
        path.join(directory, 'home'),
        path.join(directory, 'linked-home'),
      );
      vi.stubEnv('QWEN_HOME', path.join(directory, 'linked-home'));
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', source);
      const entry = path.join(directory, 'cli.js');
      const runtimeVersion = '0.25.3';
      const jar = Buffer.from('PK\x03\x04linked');
      const digest = createHash('sha256').update(jar).digest('hex');
      vi.stubGlobal(
        'fetch',
        async (url: string) =>
          new Response(
            String(url).endsWith('.sha256')
              ? `${digest}  qwen-managed-agent-server-${runtimeVersion}.jar`
              : jar,
          ),
      );
      await writeFile(
        path.join(source, 'jre', 'bin', 'java'),
        '#!/bin/sh\necho java.specification.version = 21\n',
      );
      const bundledManifest = {
        schemaVersion: 1,
        protocolVersion: 1,
        runtimeVersion,
        serverSha256: digest,
      };
      const runtime = await resolveManagedLocalRuntime(entry, undefined, {
        bundledManifest,
      });
      const plan = await resolveManagedUpdate(
        runtime,
        'bundled',
        directory,
        undefined,
      );
      await plan!.prepare({ runtimeVersion }, { consent: true });
      await plan!.commit!({ runtimeVersion });
      setServeHost({ getVersion: async () => runtimeVersion });
      const adopted = await resolveManagedLocalRuntime(entry, undefined, {
        bundledManifest,
      });
      expect(adopted).toMatchObject({ adopted: true, source: 'explicit' });
      expect(adopted.serverJar).toContain('linked-home');
      const nextPlan = await resolveManagedUpdate(
        adopted,
        'bundled',
        directory,
        undefined,
      );
      expect(nextPlan).toBeDefined();
      expect(nextPlan?.needsConsent).toBe(false);
    });
    it('rejects a physical overlap through a symlinked QWEN_HOME', async () => {
      const { resolveManagedUpdate } = await import(
        './managed-local-update.js'
      );
      const home = path.join(directory, 'home');
      await mkdir(home);
      const linkedHome = path.join(directory, 'linked-home');
      await symlink(home, linkedHome);
      const runtimeDir = path.join(
        home,
        'managed-runtime',
        '0.25.3',
        `${process.platform}-${process.arch}`,
      );
      const installed = await install(runtimeDir);
      vi.stubEnv('QWEN_HOME', linkedHome);
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', installed);
      const entry = path.join(directory, 'cli.js');
      const runtime = await resolveManagedLocalRuntime(entry);
      expect(runtime.source).toBe('explicit');
      expect(
        await resolveManagedUpdate(runtime, 'bundled', directory, undefined),
      ).toBeUndefined();
    });

    it('rejects a symlinked explicit runtime path and allows a read-only owned runtime', async () => {
      const { resolveManagedUpdate } = await import(
        './managed-local-update.js'
      );
      const realParent = path.join(directory, 'real-parent');
      const runtimeDir = await install(path.join(realParent, 'runtime'));
      const linkedParent = path.join(directory, 'linked-parent');
      await symlink(realParent, linkedParent);
      const entry = path.join(directory, 'cli.js');
      vi.stubEnv(
        'QWEN_MANAGED_LOCAL_RUNTIME_DIR',
        path.join(linkedParent, 'runtime'),
      );
      expect(
        await resolveManagedUpdate(
          await resolveManagedLocalRuntime(entry),
          'bundled',
          directory,
          undefined,
        ),
      ).toBeUndefined();

      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', runtimeDir);
      await chmod(runtimeDir, 0o555);
      try {
        const plan = await resolveManagedUpdate(
          await resolveManagedLocalRuntime(entry),
          'bundled',
          directory,
          undefined,
        );
        expect(plan?.needsConsent).toBe(true);
      } finally {
        await chmod(runtimeDir, 0o755);
      }
      await mkdir(path.join(directory, 'home'), { recursive: true });
      await writeFile(
        path.join(directory, 'home', 'managed-runtime'),
        'blocked',
      );
      const blockedRuntime = await resolveManagedLocalRuntime(entry);
      expect(blockedRuntime.source).toBe('explicit');
      expect(
        await resolveManagedUpdate(
          blockedRuntime,
          'bundled',
          directory,
          undefined,
        ),
      ).toBeUndefined();
    });
    const installHome = () =>
      install(
        path.join(
          directory,
          'home',
          'managed-runtime',
          '0.25.3',
          `${process.platform}-${process.arch}`,
        ),
      );
    const useSystemJava = async () => {
      manifest['javaSource'] = 'system';
      await save();
      await rm(path.join(directory, 'jre'), { recursive: true });
    };
    const createJava = async (name: string, major = '21') => {
      const home = path.join(directory, name);
      const executable = path.join(home, 'bin', 'java');
      await mkdir(path.dirname(executable), { recursive: true });
      await writeFile(
        executable,
        `#!/bin/sh\nprintf '%s\\n' '    java.specification.version = ${major}' >&2\n`,
        { mode: 0o755 },
      );
      return { home, executable };
    };

    it('reuses a verified system Java cache without overwriting it', async () => {
      const { resolveManagedUpdate } = await import(
        './managed-local-update.js'
      );
      await installHome();
      const runtime = await resolveManagedLocalRuntime(
        path.join(directory, 'cli.js'),
      );
      const plan = await resolveManagedUpdate(
        runtime,
        'bundled',
        directory,
        undefined,
      );
      const destination = await install(
        path.join(
          directory,
          'home',
          'managed-runtime',
          '0.25.4',
          `${process.platform}-${process.arch}`,
        ),
      );
      await rm(path.join(destination, 'jre'), { recursive: true });
      await writeFile(
        path.join(destination, 'manifest.json'),
        JSON.stringify({
          ...manifest,
          javaSource: 'system',
          cliVersion: '0.25.4',
        }),
      );
      vi.stubEnv('JAVA_HOME', (await createJava('system')).home);
      await plan!.prepare({ runtimeVersion: '0.25.4' });
      await plan!.recheck!({ runtimeVersion: '0.25.4' });
      await expect(
        readFile(path.join(destination, 'jre', 'bin', 'java')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('plans updates for an installed system-Java runtime', async () => {
      const { resolveManagedUpdate } = await import(
        './managed-local-update.js'
      );
      const installed = await installHome();
      await writeFile(
        path.join(installed, 'manifest.json'),
        JSON.stringify({ ...manifest, javaSource: 'system' }),
      );
      await rm(path.join(installed, 'jre'), { recursive: true });
      vi.stubEnv('JAVA_HOME', (await createJava('system')).home);
      const runtime = await resolveManagedLocalRuntime(
        path.join(directory, 'cli.js'),
      );
      expect(runtime.source).toBe('installed');
      const plan = await resolveManagedUpdate(
        runtime,
        'system',
        directory,
        undefined,
      );
      expect(plan).toMatchObject({ needsConsent: false });
      expect(plan?.bundle).toBeUndefined();
      expect(plan?.prepare).toBeTypeOf('function');
    });

    it('resolves the colocated Java binary instead of requiring Java on PATH', async () => {
      vi.stubEnv('PATH', path.join(directory, 'empty'));
      vi.stubEnv('JAVA_HOME', path.join(directory, 'missing'));
      expect(await resolve()).toEqual({
        java: path.join(directory, 'jre', 'bin', 'java'),
        serverJar: path.join(directory, 'server.jar'),
        cliEntry: path.join(directory, 'cli.js'),
        serverSha256: manifest['serverSha256'],
        runtimeVersion: '0.25.3',
        protocolVersion: 1,
        source: 'explicit',
        requiresIsolatedDatabase: true,
      });
    });
    it('verifies system Java 21 via its JDK release file without spawning java', async () => {
      await useSystemJava();
      const home = path.join(directory, 'jdk-release-fastpath');
      const executable = path.join(home, 'bin', 'java');
      await mkdir(path.dirname(executable), { recursive: true });
      await writeFile(executable, '#!/bin/sh\nexit 99\n', { mode: 0o755 });
      await writeFile(
        path.join(home, 'release'),
        'JAVA_VERSION="21.0.11"\n',
        'utf8',
      );
      vi.stubEnv('JAVA_HOME', home);
      vi.stubEnv('PATH', path.join(directory, 'empty'));
      expect((await resolve()).java).toBe(executable);
    });
    it('falls back to probing java when JDK release file is not Java 21', async () => {
      await useSystemJava();
      const selected = await createJava('jdk-17-release', '17');
      await writeFile(
        path.join(selected.home, 'release'),
        'JAVA_VERSION="17.0.10"\n',
        'utf8',
      );
      vi.stubEnv('JAVA_HOME', selected.home);
      vi.stubEnv('PATH', path.join(directory, 'empty'));
      await expect(resolve()).rejects.toThrow('Found Java 17');
    });
    it('uses canonical JAVA_HOME Java for an explicitly lightweight payload', async () => {
      await useSystemJava();
      const selected = await createJava('java home');
      const link = path.join(directory, 'linked-java-home');
      await symlink(selected.home, link);
      vi.stubEnv('JAVA_HOME', link);
      vi.stubEnv('PATH', path.join(directory, 'empty'));
      expect((await resolve()).java).toBe(selected.executable);
    });
    it('uses the first executable Java on PATH when JAVA_HOME is unset', async () => {
      await useSystemJava();
      const disabled = await createJava('not-executable', '17');
      await chmod(disabled.executable, 0o644);
      const selected = await createJava('path-java');
      vi.stubEnv(
        'PATH',
        [
          path.dirname(disabled.executable),
          path.dirname(selected.executable),
        ].join(path.delimiter),
      );
      expect((await resolve()).java).toBe(selected.executable);
    });
    it.each(['missing', '17', '25', '21.0.12', 'malformed'])(
      'refuses %s JAVA_HOME without trying a valid Java on PATH',
      async (major) => {
        await useSystemJava();
        const alternative = await createJava('valid-path-java');
        const selected =
          major === 'missing'
            ? { home: path.join(directory, 'missing') }
            : await createJava('selected-java', major);
        vi.stubEnv('JAVA_HOME', selected.home);
        vi.stubEnv('PATH', path.dirname(alternative.executable));
        await expect(resolve()).rejects.toThrow('requires local Java 21');
      },
    );
    it('refuses the first wrong Java on PATH rather than finding another version', async () => {
      await useSystemJava();
      const first = await createJava('first', '17');
      const second = await createJava('second');
      vi.stubEnv(
        'PATH',
        [path.dirname(first.executable), path.dirname(second.executable)].join(
          path.delimiter,
        ),
      );
      await expect(resolve()).rejects.toThrow('requires local Java 21');
    });
    it('provides a local-Java installation hint when PATH has no Java', async () => {
      await useSystemJava();
      vi.stubEnv('PATH', path.join(directory, 'empty'));
      await expect(resolve()).rejects.toThrow(
        'No executable java found on PATH',
      );
    });
    it('ignores empty PATH segments instead of probing an executable java in cwd', async () => {
      await useSystemJava();
      const goodJava21 = await createJava('good-jdk-21', '21');
      const plantedDir = path.join(directory, 'planted-cwd');
      await mkdir(plantedDir, { recursive: true });
      const plantedJava = path.join(plantedDir, 'java');
      await writeFile(
        plantedJava,
        '#!/bin/sh\necho "    java.specification.version = 17" >&2\n',
        { mode: 0o755 },
      );
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(plantedDir);
      try {
        vi.stubEnv('PATH', `:${path.dirname(goodJava21.executable)}`);
        expect((await resolve()).java).toBe(goodJava21.executable);
        vi.stubEnv(
          'PATH',
          `${path.join(directory, 'empty')}::${path.dirname(goodJava21.executable)}`,
        );
        expect((await resolve()).java).toBe(goodJava21.executable);
      } finally {
        cwdSpy.mockRestore();
      }
    });
    it('reports the detected Java major version and setup guidance when PATH has a non-21 Java', async () => {
      await useSystemJava();
      const java27 = await createJava('jdk-27', '27');
      vi.stubEnv('PATH', path.dirname(java27.executable));
      await expect(resolve()).rejects.toThrow(
        /Found Java 27 at .* \(from PATH\), but Java 21 is required\. Set JAVA_HOME=.*managed\.javaHome/,
      );
    });
    it('uses managed.javaHome from user settings when JAVA_HOME is unset, and lets system settings override user settings', async () => {
      await useSystemJava();
      const java27 = await createJava('jdk-27', '27');
      const userJava21 = await createJava('user-jdk-21', '21');
      const systemJava21 = await createJava('system-jdk-21', '21');
      vi.stubEnv('PATH', path.dirname(java27.executable));

      const userHome = path.join(directory, 'home');
      await mkdir(userHome, { recursive: true });
      await writeFile(
        path.join(userHome, 'settings.json'),
        JSON.stringify({ managed: { javaHome: userJava21.home } }),
      );
      expect((await resolve()).java).toBe(userJava21.executable);

      const systemSettings = path.join(directory, 'system', 'settings.json');
      await mkdir(path.dirname(systemSettings), { recursive: true });
      await writeFile(
        systemSettings,
        JSON.stringify({ managed: { javaHome: systemJava21.home } }),
      );
      expect((await resolve()).java).toBe(systemJava21.executable);
    });
    it('keeps explicit JAVA_HOME authoritative over managed.javaHome without falling back', async () => {
      await useSystemJava();
      const userJava21 = await createJava('user-jdk-21', '21');
      const wrongEnvJava = await createJava('env-jdk-27', '27');
      const userHome = path.join(directory, 'home');
      await mkdir(userHome, { recursive: true });
      await writeFile(
        path.join(userHome, 'settings.json'),
        JSON.stringify({ managed: { javaHome: userJava21.home } }),
      );
      vi.stubEnv('JAVA_HOME', wrongEnvJava.home);
      await expect(resolve()).rejects.toThrow(
        /Found Java 27 at .* \(from JAVA_HOME\), but Java 21 is required/,
      );
    });
    it('refuses an invalid managed.javaHome instead of falling back to PATH', async () => {
      await useSystemJava();
      const pathJava21 = await createJava('path-jdk-21', '21');
      const wrongConfigured = await createJava('cfg-jdk-17', '17');
      const userHome = path.join(directory, 'home');
      await mkdir(userHome, { recursive: true });
      await writeFile(
        path.join(userHome, 'settings.json'),
        JSON.stringify({ managed: { javaHome: wrongConfigured.home } }),
      );
      vi.stubEnv('PATH', path.dirname(pathJava21.executable));
      await expect(resolve()).rejects.toThrow(
        /Found Java 17 at .* \(from managed\.javaHome\), but Java 21 is required/,
      );
    });
    it('rejects non-string or missing managed.javaHome while treating whitespace-only as unset', async () => {
      await useSystemJava();
      const pathJava21 = await createJava('path-jdk-21', '21');
      vi.stubEnv('PATH', path.dirname(pathJava21.executable));
      const userHome = path.join(directory, 'home');
      await mkdir(userHome, { recursive: true });

      await writeFile(
        path.join(userHome, 'settings.json'),
        JSON.stringify({ managed: { javaHome: '   ' } }),
      );
      expect((await resolve()).java).toBe(pathJava21.executable);

      await writeFile(
        path.join(userHome, 'settings.json'),
        JSON.stringify({ managed: { javaHome: 21 } }),
      );
      await expect(resolve()).rejects.toThrow(
        'Setting "managed.javaHome" must be a string path.',
      );

      await writeFile(
        path.join(userHome, 'settings.json'),
        JSON.stringify({
          managed: { javaHome: path.join(directory, 'missing-jdk') },
        }),
      );
      await expect(resolve()).rejects.toThrow(
        /No executable java found in managed\.javaHome\/bin/,
      );
    });
    it('never reads managed.javaHome from workspace settings', async () => {
      await useSystemJava();
      const workspaceJava21 = await createJava('workspace-jdk-21', '21');
      const workspaceDir = path.join(directory, 'workspace');
      await mkdir(path.join(workspaceDir, '.qwen'), { recursive: true });
      await writeFile(
        path.join(workspaceDir, '.qwen', 'settings.json'),
        JSON.stringify({ managed: { javaHome: workspaceJava21.home } }),
      );
      const cwdSpy = vi.spyOn(process, 'cwd').mockReturnValue(workspaceDir);
      try {
        vi.stubEnv('PATH', path.join(directory, 'empty'));
        await expect(resolve()).rejects.toThrow(
          'No executable java found on PATH',
        );
      } finally {
        cwdSpy.mockRestore();
      }
    });
    it('expands a leading tilde in managed.javaHome', async () => {
      await useSystemJava();
      const fakeHome = path.join(directory, 'fake-home');
      const jdk = await createJava(path.join('fake-home', 'opt', 'jdk-21'));
      const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      try {
        const userHome = path.join(directory, 'home');
        await mkdir(userHome, { recursive: true });
        await writeFile(
          path.join(userHome, 'settings.json'),
          JSON.stringify({ managed: { javaHome: '~/opt/jdk-21' } }),
        );
        vi.stubEnv('PATH', path.join(directory, 'empty'));
        expect((await resolve()).java).toBe(jdk.executable);
      } finally {
        homedirSpy.mockRestore();
      }
    });
    it('bounds the version probe and refuses a Java executable that hangs', async () => {
      await useSystemJava();
      const selected = await createJava('hanging-java');
      await writeFile(selected.executable, '#!/bin/sh\nexec /bin/sleep 30\n');
      vi.stubEnv('JAVA_HOME', selected.home);
      await expect(resolve()).rejects.toThrow('Could not verify Java 21');
    }, 15_000);
    it.each([undefined, 'bundled'])(
      'does not use local Java for an incomplete bundled payload (%s)',
      async (source) => {
        if (source) manifest['javaSource'] = source;
        await save();
        await rm(path.join(directory, 'jre'), { recursive: true });
        const alternative = await createJava('system-java');
        vi.stubEnv('JAVA_HOME', alternative.home);
        await expect(resolve()).rejects.toThrow('verification failed');
      },
    );
    it('refuses an unknown Java source', async () => {
      manifest['javaSource'] = 'auto';
      await save();
      await expect(resolve()).rejects.toThrow('must match CLI');
    });
    it.each(['cliVersion', 'target', 'javaMajor'])(
      'refuses mismatched %s',
      async (field) => {
        manifest[field] = 'wrong';
        await save();
        await expect(resolve()).rejects.toThrow('must match CLI');
      },
    );
    it('refuses a modified server or wrong Java runtime before spawn', async () => {
      await writeFile(path.join(directory, 'server.jar'), 'changed');
      await expect(resolve()).rejects.toThrow('checksum mismatch');
      manifest['serverSha256'] = createHash('sha256')
        .update('changed')
        .digest('hex');
      await save();
      await writeFile(
        path.join(directory, 'jre', 'release'),
        'JAVA_VERSION="17.0.1"\n',
      );
      await expect(resolve()).rejects.toThrow('not Java 21');
    });
    it('accepts bundled Java 21 release lines with trailing horizontal whitespace and rejects malformed lines', async () => {
      for (const line of [
        'JAVA_VERSION="21.0.11" \n',
        'JAVA_VERSION="21.0.11"\t \r\n',
        'JAVA_VERSION="21"  ',
      ]) {
        await writeFile(path.join(directory, 'jre', 'release'), line, 'utf8');
        expect((await resolve()).java).toBe(
          path.join(directory, 'jre', 'bin', 'java'),
        );
      }
      for (const badLine of [
        'JAVA_VERSION="21.0.11" trailing\n',
        'JAVA_VERSION="21.0.11\n',
      ]) {
        await writeFile(
          path.join(directory, 'jre', 'release'),
          badLine,
          'utf8',
        );
        await expect(resolve()).rejects.toThrow('not Java 21');
      }
    });
    it('provides an actionable missing-payload error without source-checkout instructions by default, and includes dev guidance under DEV=true', async () => {
      const savedDev = process.env['DEV'];
      delete process.env['DEV'];
      try {
        await rm(path.join(directory, 'manifest.json'));
        const userErr = await resolve().catch((error: unknown) => error);
        expect(userErr).toBeInstanceOf(Error);
        expect((userErr as Error).message).toMatch(
          /Managed runtime is missing or invalid.*QWEN_MANAGED_LOCAL_RUNTIME_DIR/,
        );
        expect((userErr as Error).message).not.toContain('dev:managed-local');

        process.env['DEV'] = 'true';
        await expect(resolve()).rejects.toThrow(/dev:managed-local/);
      } finally {
        if (savedDev === undefined) {
          delete process.env['DEV'];
        } else {
          process.env['DEV'] = savedDev;
        }
      }
    });
    it('discovers an exact version and platform runtime in Qwen home', async () => {
      const installed = await installHome();
      const runtime = await resolveManagedLocalRuntime(
        path.join(directory, 'cli.js'),
      );
      expect(runtime).toEqual({
        java: path.join(installed, 'jre', 'bin', 'java'),
        serverJar: path.join(installed, 'server.jar'),
        cliEntry: path.join(directory, 'cli.js'),
        serverSha256: manifest['serverSha256'],
        runtimeVersion: '0.25.3',
        protocolVersion: 1,
        source: 'installed',
      });
    });
    it('keeps an installed runtime with a bundled JRE usable without system Java and reports javaSource bundled', async () => {
      const installed = await installHome();
      vi.stubEnv('PATH', path.join(directory, 'empty'));
      vi.stubEnv('JAVA_HOME', path.join(directory, 'missing'));
      const runtime = await resolveManagedLocalRuntime(
        path.join(directory, 'cli.js'),
      );
      expect(runtime).toMatchObject({
        java: path.join(installed, 'jre', 'bin', 'java'),
        source: 'installed',
      });
      expect(await readManagedLocalRuntimeMetadata(runtime)).toMatchObject({
        javaSource: 'bundled',
      });
    });
    it('keeps a colocated payload authoritative even when it becomes invalid', async () => {
      await installHome();
      const colocated = await install(path.join(directory, 'managed-runtime'));
      const entry = path.join(directory, 'cli.js');
      const runtime = await resolveManagedLocalRuntime(entry);
      expect(runtime.serverJar).toBe(path.join(colocated, 'server.jar'));
      expect(runtime.source).toBe('colocated');
      await rm(path.join(colocated, 'manifest.json'));
      await expect(resolveManagedLocalRuntime(entry)).rejects.toThrow(
        `invalid at ${colocated}`,
      );
    });
    it('does not replace an explicitly selected missing runtime with an installed one', async () => {
      await installHome();
      await install(path.join(directory, 'managed-runtime'));
      const selected = path.join(directory, 'missing');
      vi.stubEnv('QWEN_MANAGED_LOCAL_RUNTIME_DIR', selected);
      await expect(
        resolveManagedLocalRuntime(path.join(directory, 'cli.js')),
      ).rejects.toThrow(`invalid at ${selected}`);
    });
    it('requires local Java before downloading a missing default runtime', async () => {
      vi.stubEnv('PATH', path.join(directory, 'empty'));
      const download = vi.fn();
      vi.stubGlobal('fetch', download);
      await expect(
        resolveManagedLocalRuntime(path.join(directory, 'cli.js')),
      ).rejects.toThrow('requires local Java 21');
      expect(download).not.toHaveBeenCalled();
    });
    it('downloads a missing default runtime and then uses it offline without replacing corrupt cache contents', async () => {
      const selected = await createJava('local-java');
      vi.stubEnv('JAVA_HOME', selected.home);
      const jar = Buffer.from('504b030401020304', 'hex');
      const digest = createHash('sha256').update(jar).digest('hex');
      const download = vi.fn(
        async (url: string) =>
          new Response(
            url.endsWith('.sha256')
              ? `${digest}  qwen-managed-agent-server-0.25.3.jar\n`
              : jar,
          ),
      );
      vi.stubGlobal('fetch', download);
      const entry = path.join(directory, 'cli.js');
      const runtime = await resolveManagedLocalRuntime(entry);
      expect(runtime.java).toBe(selected.executable);
      expect(runtime.serverJar).toBe(
        path.join(
          directory,
          'home',
          'managed-runtime',
          '0.25.3',
          `${process.platform}-${process.arch}`,
          'server.jar',
        ),
      );
      expect(download).toHaveBeenCalledTimes(2);
      download.mockRejectedValue(new Error('offline'));
      expect(await resolveManagedLocalRuntime(entry)).toEqual(runtime);
      await writeFile(runtime.serverJar, 'corrupt cached server');
      await expect(resolveManagedLocalRuntime(entry)).rejects.toThrow(
        'checksum mismatch',
      );
      expect(download).toHaveBeenCalledTimes(2);
    });
    it.each([
      { ...process.versions, node: '21.7.3' },
      { ...process.versions, bun: '1.2.3' },
    ])(
      'refuses an unsupported JavaScript runtime before loading the payload',
      async (versions) => {
        vi.stubGlobal('process', { ...process, versions });
        await expect(resolve()).rejects.toThrow('requires Node.js 22 or newer');
      },
    );
    it('refuses a TypeScript source CLI entry with an actionable dev command', async () => {
      const tsEntry = path.join(directory, 'index.ts');
      await writeFile(tsEntry, 'export {};\n');
      await expect(
        resolveManagedLocalRuntime(tsEntry, directory),
      ).rejects.toThrow('npm run dev:managed-local');
    });
  },
);
