/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isManagedLocalRuntimeCacheEnabled,
  prepareManagedLocalJavaLaunch,
  scrubJvmLaunchEnv,
  startManagedLocalCdsTraining,
} from './managed-local-runtime-cache.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function createFakeJava(
  dir: string,
  scriptBody: string,
): Promise<string> {
  const javaPath = path.join(dir, 'fake-java');
  await writeFile(javaPath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  await chmod(javaPath, 0o755);
  return javaPath;
}

const VALID_SHA = 'a'.repeat(64);
const UPDATED_SHA = 'b'.repeat(64);

describe('managed-local-runtime-cache', () => {
  it('parses runtime cache enablement flags cleanly', () => {
    expect(isManagedLocalRuntimeCacheEnabled(undefined)).toBe(true);
    expect(isManagedLocalRuntimeCacheEnabled('')).toBe(true);
    expect(isManagedLocalRuntimeCacheEnabled('1')).toBe(true);
    expect(isManagedLocalRuntimeCacheEnabled('true')).toBe(true);
    expect(isManagedLocalRuntimeCacheEnabled('0')).toBe(false);
    expect(isManagedLocalRuntimeCacheEnabled('false')).toBe(false);
    expect(isManagedLocalRuntimeCacheEnabled(' OFF ')).toBe(false);
    expect(isManagedLocalRuntimeCacheEnabled('No')).toBe(false);
  });

  it('scrubs JVM launch override environment variables', () => {
    expect(
      scrubJvmLaunchEnv({
        PATH: '/usr/bin',
        JAVA_TOOL_OPTIONS: '-Xmx16m',
        JDK_JAVA_OPTIONS: '-Dfoo=1',
        _JAVA_OPTIONS: '-Xms8m',
        KEEP_ME: 'yes',
      }),
    ).toEqual({
      PATH: '/usr/bin',
      KEEP_ME: 'yes',
    });
  });

  it('falls back to fat-jar when disabled, missing sha256, or paths do not exist', async () => {
    const dataDir = await makeTempDir('managed-cache-fallback-');
    const missing = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: {
        java: '/nonexistent/java',
        serverJar: '/nonexistent/server.jar',
        serverSha256: VALID_SHA,
      },
    });
    expect(missing).toEqual({
      args: ['-jar', '/nonexistent/server.jar'],
      mode: 'fat-jar',
      needsCdsTraining: false,
    });

    const disabled = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      enabled: false,
      runtime: {
        java: '/nonexistent/java',
        serverJar: '/nonexistent/server.jar',
        serverSha256: VALID_SHA,
      },
    });
    expect(disabled.mode).toBe('fat-jar');

    const noSha = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: {
        java: '/nonexistent/java',
        serverJar: '/nonexistent/server.jar',
      },
    });
    expect(noSha.mode).toBe('fat-jar');
  });

  it('extracts on cold miss, trains AppCDS in an isolated directory, and reuses CDS on subsequent launches', async () => {
    const root = await makeTempDir('managed-cache-e2e-');
    const dataDir = path.join(root, 'data');
    await mkdir(dataDir, { mode: 0o700 });
    const serverJar = path.join(root, 'server.jar');
    await writeFile(serverJar, 'fake-fat-jar-bytes');
    const envDumpFile = path.join(root, 'captured-env.txt');
    const invocationsFile = path.join(root, 'invocations.log');

    const fakeJava = await createFakeJava(
      root,
      `
echo "$*" >> "${invocationsFile}"
case "$1" in
  -Djarmode=tools)
    dest=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--destination" ]; then dest="$arg"; fi
      prev="$arg"
    done
    if [ -n "$JAVA_TOOL_OPTIONS" ] || [ -n "$JDK_JAVA_OPTIONS" ] || [ -n "$_JAVA_OPTIONS" ]; then
      echo "LEAKED_JVM_OPT" >&2
      exit 42
    fi
    mkdir -p "$dest/lib"
    printf 'thin-jar' > "$dest/server.jar"
    printf 'dep-jar' > "$dest/lib/dep.jar"
    exit 0
    ;;
  -XX:ArchiveClassesAtExit=*)
    out="\${1#-XX:ArchiveClassesAtExit=}"
    {
      echo "SPRING_PROFILES_ACTIVE=$SPRING_PROFILES_ACTIVE"
      echo "SPRING_APPLICATION_JSON=$SPRING_APPLICATION_JSON"
      echo "SPRING_DATASOURCE_URL=$SPRING_DATASOURCE_URL"
      echo "SERVER_PORT=$SERVER_PORT"
      echo "MANAGEMENT_ENDPOINTS=$MANAGEMENT_ENDPOINTS"
      echo "QWEN_SERVER_TOKEN=$QWEN_SERVER_TOKEN"
      echo "QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY=$QWEN_MANAGED_AGENT_LOCAL_DATA_DIRECTORY"
      echo "QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL=$QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL"
      echo "QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY=$QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY"
      echo "JAVA_TOOL_OPTIONS=$JAVA_TOOL_OPTIONS"
    } > "${envDumpFile}"
    printf 'fake-cds-archive-bytes' > "$out"
    exit 0
    ;;
esac
exit 1
`,
    );

    // 1. Cold miss extracts fat JAR and requests background CDS training.
    const cold = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: { java: fakeJava, serverJar, serverSha256: VALID_SHA },
      env: {
        PATH: process.env['PATH'],
        JAVA_TOOL_OPTIONS: '-Xmx8m',
        JDK_JAVA_OPTIONS: '-Xms4m',
        _JAVA_OPTIONS: '-Dbad=1',
      },
    });
    expect(cold.mode).toBe('extracted');
    expect(cold.needsCdsTraining).toBe(true);
    expect(cold.extractedJar).toBeDefined();
    expect(cold.args).toEqual(['-jar', cold.extractedJar]);

    // 2. Warm launch before CDS training finishes reuses extracted JAR without re-extracting.
    const warmExtracted = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: { java: fakeJava, serverJar, serverSha256: VALID_SHA },
    });
    expect(warmExtracted.mode).toBe('extracted');
    expect(warmExtracted.needsCdsTraining).toBe(true);
    expect(
      (await readFile(invocationsFile, 'utf8')).trim().split('\n'),
    ).toHaveLength(1);

    // 3. Background AppCDS training isolates env & throwaway data dir and writes application.jsa.
    const training = startManagedLocalCdsTraining({
      dataDirectory: dataDir,
      plan: cold,
      env: {
        PATH: process.env['PATH'],
        SPRING_DATASOURCE_URL: 'jdbc:mysql://ambient:3306/bad',
        SERVER_PORT: '9999',
        MANAGEMENT_ENDPOINTS: 'bad',
        QWEN_SERVER_TOKEN: 'real-secret-token',
        QWEN_MANAGED_AGENT_AUTH_SIGNING_KEY: 'real-user-signing-key',
        JAVA_TOOL_OPTIONS: '-Xmx8m',
      },
    });
    expect(await training.done).toBe(true);

    const capturedEnv = await readFile(envDumpFile, 'utf8');
    expect(capturedEnv).toContain('SPRING_PROFILES_ACTIVE=managed-local');
    expect(capturedEnv).toContain('"server.port":"0"');
    expect(capturedEnv).toContain(
      'QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL=http://127.0.0.1:1',
    );
    expect(capturedEnv).toContain('SPRING_DATASOURCE_URL=\n');
    expect(capturedEnv).toContain('SERVER_PORT=\n');
    expect(capturedEnv).toContain('MANAGEMENT_ENDPOINTS=\n');
    expect(capturedEnv).toContain('QWEN_SERVER_TOKEN=\n');
    expect(capturedEnv).toContain('JAVA_TOOL_OPTIONS=\n');
    expect(capturedEnv).not.toContain('real-user-signing-key');
    expect(capturedEnv).not.toContain(`=${dataDir}\n`);

    // Throwaway training directory must be cleaned up after completion.
    const cacheRootEntries = await readdir(path.join(dataDir, 'runtime-cache'));
    expect(cacheRootEntries.some((name) => name.startsWith('.train-'))).toBe(
      false,
    );

    // 4. Subsequent launch hits AppCDS directly without spawning extra processes.
    const warmCds = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: { java: fakeJava, serverJar, serverSha256: VALID_SHA },
    });
    expect(warmCds.mode).toBe('cds');
    expect(warmCds.needsCdsTraining).toBe(false);
    expect(warmCds.args).toEqual([
      '-Xshare:auto',
      `-XX:SharedArchiveFile=${cold.jsaPath}`,
      '-jar',
      cold.extractedJar,
    ]);
    expect(
      (await readFile(invocationsFile, 'utf8')).trim().split('\n'),
    ).toHaveLength(2);

    // 5. Updating serverSha256 prunes the previous cache entry and rebuilds cleanly.
    const upgraded = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: { java: fakeJava, serverJar, serverSha256: UPDATED_SHA },
    });
    expect(upgraded.mode).toBe('extracted');
    expect(upgraded.cacheDir).not.toBe(cold.cacheDir);
    expect(existsSync(cold.cacheDir!)).toBe(false);
  });

  it('cancels in-flight background CDS training and removes temporary files and directories', async () => {
    const root = await makeTempDir('managed-cache-cancel-');
    const dataDir = path.join(root, 'data');
    await mkdir(dataDir, { mode: 0o700 });
    const serverJar = path.join(root, 'server.jar');
    await writeFile(serverJar, 'fake-fat-jar-bytes');
    const startedMarker = path.join(root, 'training-started');

    const fakeJava = await createFakeJava(
      root,
      `
case "$1" in
  -Djarmode=tools)
    dest=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--destination" ]; then dest="$arg"; fi
      prev="$arg"
    done
    mkdir -p "$dest/lib"
    printf 'thin-jar' > "$dest/server.jar"
    exit 0
    ;;
  -XX:ArchiveClassesAtExit=*)
    out="\${1#-XX:ArchiveClassesAtExit=}"
    printf 'partial' > "$out"
    printf 'started' > "${startedMarker}"
    sleep 30
    exit 0
    ;;
esac
exit 1
`,
    );

    const plan = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: { java: fakeJava, serverJar, serverSha256: VALID_SHA },
    });
    expect(plan.needsCdsTraining).toBe(true);

    const training = startManagedLocalCdsTraining({
      dataDirectory: dataDir,
      plan,
    });
    const deadline = Date.now() + 5_000;
    while (!existsSync(startedMarker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(existsSync(startedMarker)).toBe(true);

    await training.cancel();
    expect(await training.done).toBe(false);
    expect(existsSync(plan.jsaPath!)).toBe(false);
    const cacheRootEntries = await readdir(path.join(dataDir, 'runtime-cache'));
    expect(cacheRootEntries.some((name) => name.startsWith('.train-'))).toBe(
      false,
    );
    const activeEntries = await readdir(plan.cacheDir!);
    expect(
      activeEntries.some((name) => name.startsWith('application.jsa.tmp-')),
    ).toBe(false);
  });

  it('falls back safely when extraction fails, is aborted, or encounters a symlinked cache root', async () => {
    const root = await makeTempDir('managed-cache-errors-');
    const dataDir = path.join(root, 'data');
    await mkdir(dataDir, { mode: 0o700 });
    const serverJar = path.join(root, 'server.jar');
    await writeFile(serverJar, 'fake-fat-jar-bytes');

    const failingJava = await createFakeJava(root, 'exit 1');
    const failed = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: { java: failingJava, serverJar, serverSha256: VALID_SHA },
    });
    expect(failed).toEqual({
      args: ['-jar', serverJar],
      mode: 'fat-jar',
      needsCdsTraining: false,
    });

    const controller = new AbortController();
    controller.abort();
    const aborted = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: { java: failingJava, serverJar, serverSha256: VALID_SHA },
      signal: controller.signal,
    });
    expect(aborted.mode).toBe('fat-jar');

    const symlinkDataDir = path.join(root, 'symlink-data');
    const decoyDir = path.join(root, 'decoy');
    await mkdir(symlinkDataDir, { mode: 0o700 });
    await mkdir(decoyDir, { mode: 0o700 });
    await symlink(decoyDir, path.join(symlinkDataDir, 'runtime-cache'));
    expect(
      (
        await lstat(path.join(symlinkDataDir, 'runtime-cache'))
      ).isSymbolicLink(),
    ).toBe(true);
    const symlinkFallback = await prepareManagedLocalJavaLaunch({
      dataDirectory: symlinkDataDir,
      runtime: { java: failingJava, serverJar, serverSha256: VALID_SHA },
    });
    expect(symlinkFallback).toEqual({
      args: ['-jar', serverJar],
      mode: 'fat-jar',
      needsCdsTraining: false,
    });
  });

  it('waits for timed-out training child to exit before cleaning up throwaway directory', async () => {
    const root = await makeTempDir('managed-cache-timeout-');
    const dataDir = path.join(root, 'data');
    await mkdir(dataDir, { mode: 0o700 });
    const serverJar = path.join(root, 'server.jar');
    await writeFile(serverJar, 'fake-fat-jar-bytes');
    const exitedMarker = path.join(root, 'training-exited');

    const slowJava = await createFakeJava(
      root,
      `
case "$1" in
  -Djarmode=tools)
    dest=""
    prev=""
    for arg in "$@"; do
      if [ "$prev" = "--destination" ]; then dest="$arg"; fi
      prev="$arg"
    done
    mkdir -p "$dest/lib"
    printf 'thin-jar' > "$dest/server.jar"
    exit 0
    ;;
  -XX:ArchiveClassesAtExit=*)
    trap 'sleep 0.1; printf exited > "${exitedMarker}"; exit 143' TERM
    sleep 30 &
    wait
    ;;
esac
exit 1
`,
    );

    const plan = await prepareManagedLocalJavaLaunch({
      dataDirectory: dataDir,
      runtime: { java: slowJava, serverJar, serverSha256: VALID_SHA },
    });
    expect(plan.needsCdsTraining).toBe(true);

    const training = startManagedLocalCdsTraining({
      dataDirectory: dataDir,
      plan,
      timeoutMs: 150,
    });
    expect(await training.done).toBe(false);
    expect(existsSync(exitedMarker)).toBe(true);
    expect(existsSync(plan.jsaPath!)).toBe(false);
    const cacheRootEntries = await readdir(path.join(dataDir, 'runtime-cache'));
    expect(cacheRootEntries.some((name) => name.startsWith('.train-'))).toBe(
      false,
    );
  });
});
