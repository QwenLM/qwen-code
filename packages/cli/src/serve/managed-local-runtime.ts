/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { access, lstat, readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { loadSettings } from '@qwen-code/settings/config/settings.js';
import { getServeHost } from '@qwen-code/serve/host.js';
import { installManagedLocalRuntime } from './managed-local-download.js';

export interface ManagedLocalRuntime {
  java: string;
  serverJar: string;
  cliEntry: string;
  serverSha256?: string;
}

const JAVA_21_RELEASE_PATTERN =
  /^JAVA_VERSION="21(?:[.\-+][^"\r\n]*)?"[ \t]*\r?$/mu;

async function tryVerifyJava21FromReleaseFile(
  javaPath: string,
): Promise<boolean> {
  const binDir = path.dirname(javaPath);
  if (path.basename(binDir) !== 'bin') return false;
  try {
    const release = await readFile(
      path.join(path.dirname(binDir), 'release'),
      'utf8',
    );
    return JAVA_21_RELEASE_PATTERN.test(release);
  } catch {
    return false;
  }
}

export interface ManagedLocalRuntimeMetadata {
  cliVersion?: string;
  javaVersion?: string;
  javaSource?: 'bundled' | 'system';
  serverSha256Prefix?: string;
}

export async function readManagedLocalRuntimeMetadata(
  runtime: Pick<ManagedLocalRuntime, 'serverJar'>,
): Promise<ManagedLocalRuntimeMetadata> {
  const directory = path.dirname(runtime.serverJar);
  const metadata: ManagedLocalRuntimeMetadata = {};
  try {
    const raw = await readFile(path.join(directory, 'manifest.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return metadata;
    }
    const manifest = parsed as Record<string, unknown>;
    if (
      typeof manifest['cliVersion'] === 'string' &&
      manifest['cliVersion'].trim().length > 0
    ) {
      metadata.cliVersion = manifest['cliVersion'].trim();
    }
    const javaSource: 'bundled' | 'system' =
      manifest['javaSource'] === 'system' ? 'system' : 'bundled';
    metadata.javaSource = javaSource;
    if (
      typeof manifest['serverSha256'] === 'string' &&
      /^[a-f0-9]{64}$/u.test(manifest['serverSha256'])
    ) {
      metadata.serverSha256Prefix = manifest['serverSha256'].slice(0, 12);
    }
    if (javaSource === 'bundled') {
      try {
        const release = await readFile(
          path.join(directory, 'jre', 'release'),
          'utf8',
        );
        const match = /^JAVA_VERSION="([^"]+)"/m.exec(release);
        if (match?.[1]) {
          metadata.javaVersion = match[1].trim();
        }
      } catch {
        // Fall back to manifest.javaMajor below when jre/release is absent.
      }
    }
    if (
      !metadata.javaVersion &&
      typeof manifest['javaMajor'] === 'number' &&
      Number.isInteger(manifest['javaMajor']) &&
      manifest['javaMajor'] > 0
    ) {
      metadata.javaVersion = String(manifest['javaMajor']);
    }
  } catch {
    // Runtime metadata is best-effort for diagnostics display.
  }
  return metadata;
}

const execFileAsync = promisify(execFile);

const JAVA_REQUIREMENT = 'Managed local serve requires local Java 21.';
const JAVA_SETUP_GUIDANCE =
  'Set JAVA_HOME=/path/to/jdk-21, configure "managed.javaHome" in ~/.qwen/settings.json, or put Java 21 first on PATH.';

function expandHomePrefix(rawPath: string): string {
  if (rawPath === '~') return os.homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

function readConfiguredManagedJavaHome(): string | undefined {
  const { merged } = loadSettings(process.cwd(), {
    consumeCorruptionEnvVars: false,
    skipLoadEnvironment: true,
    skipWorkspaceSettings: true,
    workspaceTrusted: false,
  });
  const raw: unknown = merged.managed?.javaHome;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new Error(
      `${JAVA_REQUIREMENT} Setting "managed.javaHome" must be a string path. ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  const trimmed = raw.trim();
  return trimmed ? expandHomePrefix(trimmed) : undefined;
}

async function resolveSystemJava(): Promise<string> {
  const envJavaHome = process.env['JAVA_HOME'];
  const configuredJavaHome = envJavaHome
    ? undefined
    : readConfiguredManagedJavaHome();
  const explicitJavaHome = envJavaHome || configuredJavaHome;
  const source = envJavaHome
    ? 'JAVA_HOME'
    : configuredJavaHome
      ? 'managed.javaHome'
      : 'PATH';
  const candidates = explicitJavaHome
    ? [path.resolve(explicitJavaHome, 'bin', 'java')]
    : (process.env['PATH'] ?? '')
        .split(path.delimiter)
        .filter(Boolean)
        .map((directory) => path.resolve(directory, 'java'));
  let java: string | undefined;
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      if (!(await stat(candidate)).isFile()) continue;
      java = await realpath(candidate);
      break;
    } catch {
      continue;
    }
  }
  if (!java) {
    const location =
      source === 'JAVA_HOME'
        ? `in JAVA_HOME/bin (${envJavaHome})`
        : source === 'managed.javaHome'
          ? `in managed.javaHome/bin (${configuredJavaHome})`
          : 'on PATH';
    throw new Error(
      `${JAVA_REQUIREMENT} No executable java found ${location}. ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  if (await tryVerifyJava21FromReleaseFile(java)) {
    return java;
  }
  let output: string;
  try {
    const { stdout, stderr } = await execFileAsync(
      java,
      ['-XshowSettings:properties', '-version'],
      { timeout: 10_000, maxBuffer: 64 * 1024 },
    );
    output = `${stdout}\n${stderr}`;
  } catch {
    throw new Error(
      `${JAVA_REQUIREMENT} Could not verify Java 21 at ${java} (from ${source}). ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  const match = /^\s*java\.specification\.version\s*=\s*(\S+)\s*$/mu.exec(
    output,
  );
  if (!match) {
    throw new Error(
      `${JAVA_REQUIREMENT} Could not verify Java 21 at ${java} (from ${source}). ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  const detectedVersion = match[1];
  if (detectedVersion !== '21') {
    throw new Error(
      `${JAVA_REQUIREMENT} Found Java ${detectedVersion} at ${java} (from ${source}), but Java 21 is required. ${JAVA_SETUP_GUIDANCE}`,
    );
  }
  return java;
}

export async function resolveManagedLocalRuntime(
  cliEntry = process.argv[1],
  runtimeDirectory = process.env['QWEN_MANAGED_LOCAL_RUNTIME_DIR'],
): Promise<ManagedLocalRuntime> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error('Managed local serve supports native macOS and Linux.');
  }
  if (
    'bun' in process.versions ||
    Number(process.versions.node.split('.')[0]) < 22
  ) {
    throw new Error(
      'Managed local serve requires Node.js 22 or newer; Bun is unsupported.',
    );
  }
  if (!cliEntry) throw new Error('Cannot determine the installed CLI entry.');
  const entry = await realpath(cliEntry);
  const version = await getServeHost().getVersion();
  const target = `${process.platform}-${process.arch}`;
  const installed = path.join(
    Storage.getGlobalQwenDir(),
    'managed-runtime',
    version,
    target,
  );
  let directory = runtimeDirectory;
  let systemJava: string | undefined;
  if (directory === undefined) {
    const colocated = path.join(path.dirname(entry), 'managed-runtime');
    try {
      await lstat(colocated);
      directory = colocated;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      directory = installed;
      try {
        await lstat(installed);
      } catch (installedError) {
        if ((installedError as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw installedError;
        }
        systemJava = await resolveSystemJava();
        await installManagedLocalRuntime(version, target, installed);
      }
    }
  }
  directory = path.resolve(directory);
  let manifest: unknown;
  try {
    manifest = JSON.parse(
      await readFile(path.join(directory, 'manifest.json'), 'utf8'),
    );
  } catch {
    throw new Error(
      `Managed runtime is missing or invalid at ${directory}. Install the managed-runtime archive for CLI ${version}, ${target} into ${Storage.getGlobalQwenDir()}, ` +
        'use the complete Managed local distribution, set QWEN_MANAGED_LOCAL_RUNTIME_DIR to its payload directory, or run `npm run dev:managed-local` from a source checkout.',
    );
  }
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !('schemaVersion' in manifest) ||
    manifest.schemaVersion !== 1 ||
    !('cliVersion' in manifest) ||
    manifest.cliVersion !== version ||
    !('target' in manifest) ||
    manifest.target !== target ||
    !('javaMajor' in manifest) ||
    manifest.javaMajor !== 21 ||
    ('javaSource' in manifest &&
      manifest.javaSource !== 'bundled' &&
      manifest.javaSource !== 'system') ||
    !('serverSha256' in manifest) ||
    typeof manifest.serverSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(manifest.serverSha256)
  ) {
    throw new Error(
      `Managed runtime must match CLI ${version}, ${target}, and Java 21.`,
    );
  }
  const serverJar = path.join(directory, 'server.jar');
  let java = path.join(directory, 'jre', 'bin', 'java');
  const digest = createHash('sha256');
  try {
    for await (const chunk of createReadStream(serverJar)) digest.update(chunk);
    if (digest.digest('hex') !== manifest.serverSha256) {
      throw new Error('Server checksum mismatch');
    }
    if (!(await stat(serverJar)).isFile()) throw new Error('Not a server JAR');
    if ('javaSource' in manifest && manifest.javaSource === 'system') {
      java = systemJava ?? (await resolveSystemJava());
    } else {
      await access(java, constants.X_OK);
      const release = await readFile(
        path.join(directory, 'jre', 'release'),
        'utf8',
      );
      if (!JAVA_21_RELEASE_PATTERN.test(release)) {
        throw new Error('Java runtime is not Java 21');
      }
    }
  } catch (error) {
    throw new Error(
      `Managed runtime verification failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return {
    java,
    serverJar,
    cliEntry: entry,
    serverSha256: manifest.serverSha256,
  };
}
