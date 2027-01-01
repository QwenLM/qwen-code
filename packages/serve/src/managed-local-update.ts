/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  access,
  lstat,
  readFile,
  readdir,
  realpath,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { valid } from 'semver';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { installManagedLocalRuntime } from './managed-local-download.js';
import {
  rollbackManagedAdoptionMarker,
  withManagedAdoptionMarkerLock,
  type ManagedAdoptionMarkerRollback,
} from './managed-local-recovery.js';
import {
  verifyRuntimeDirectory,
  type ManagedLocalRuntime,
} from './managed-local-runtime.js';

const target = `${process.platform}-${process.arch}`;

export function isFixedLauncher(cliEntry: string, bootstrap?: string) {
  const versionedEntry =
    /\/updates\/npm\/[^/]+\/versions\/[^/]+\/node_modules\/@qwen-code\/qwen-code\//u;
  return (
    versionedEntry.test(cliEntry) &&
    (!bootstrap || versionedEntry.test(bootstrap))
  );
}

export interface ManagedRuntimeTarget {
  runtimeVersion: string;
  serverSha256?: string;
}

export interface ManagedAdoptionCommit {
  adoptionMarker?: ManagedAdoptionMarkerRollback;
  rollback(): void;
}

export interface ManagedUpdate {
  dataDir: string;
  bundle?: string;
  explicitPath?: string;
  needsConsent: boolean;
  prepare(
    runtimeTarget: ManagedRuntimeTarget,
    options?: { consent?: boolean },
  ): Promise<void>;
  recheck?(runtimeTarget: ManagedRuntimeTarget): Promise<void>;
  commit?(
    runtimeTarget: ManagedRuntimeTarget,
  ): Promise<ManagedAdoptionCommit | undefined>;
}

async function verify(
  directory: string,
  runtimeTarget: ManagedRuntimeTarget,
  bundled: boolean,
) {
  const version = runtimeTarget.runtimeVersion;
  const result = await verifyRuntimeDirectory({
    directory,
    target,
    expectedProtocolVersion: 1,
    acceptedVersions: [version],
    ...(runtimeTarget.serverSha256
      ? { pinnedServerSha256: runtimeTarget.serverSha256 }
      : {}),
    requireNoSymlinks: true,
    source: 'installed',
    cliVersion: version,
    runtimeVersion: version,
    devMode: false,
  });
  const java = path.join(directory, 'jre', 'bin', 'java');
  if (bundled || result.java === java) {
    if (
      result.java !== java ||
      (await realpath(java)) !==
        path.join(await realpath(directory), 'jre', 'bin', 'java') ||
      !(await lstat(java)).isFile()
    ) {
      throw new Error('Expected a bundled Java 21 executable.');
    }
    const { stdout, stderr } = await promisify(execFile)(
      java,
      ['-XshowSettings:properties', '-version'],
      { cwd: directory, env: {}, timeout: 10_000, maxBuffer: 64 * 1024 },
    );
    if (
      !/^\s*java\.specification\.version\s*=\s*21\s*$/mu.test(
        `${stdout}\n${stderr}`,
      )
    ) {
      throw new Error('Bundled runtime must run Java 21.');
    }
  }
}

export async function verifyBundledRuntime(
  directory: string,
  runtimeTarget: ManagedRuntimeTarget,
) {
  await verify(directory, runtimeTarget, true);
}

export async function stageBundledRuntime(
  sourceDir: string,
  destination: string,
  runtimeTarget: ManagedRuntimeTarget,
) {
  const bundledJre = await realpath(path.join(sourceDir, 'jre'));
  await installManagedLocalRuntime(
    runtimeTarget.runtimeVersion,
    target,
    destination,
    {
      ...(runtimeTarget.serverSha256
        ? { expectedServerSha256: runtimeTarget.serverSha256 }
        : {}),
      bundledJre,
      verifyBeforePublish: (dir) => verifyBundledRuntime(dir, runtimeTarget),
    },
  );
  await verify(destination, runtimeTarget, false);
}

async function readMarkerContent(marker: string): Promise<string | undefined> {
  let info;
  try {
    info = await lstat(marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0
  ) {
    throw new Error('Managed runtime consent file is invalid.');
  }
  const content = await readFile(marker, 'utf8');
  if (!path.isAbsolute(content) || content.includes('\0'))
    throw new Error('Managed runtime consent file is invalid.');
  return content;
}

async function writeMarkerAtomically(marker: string, content: string) {
  const temporary = path.join(
    path.dirname(marker),
    `.adopted-runtime.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    await rename(temporary, marker);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

function pathContains(parent: string, child: string): boolean {
  const folds = process.platform === 'win32' || process.platform === 'darwin';
  const relative = path.relative(
    folds ? parent.toLowerCase() : parent,
    folds ? child.toLowerCase() : child,
  );
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

async function cacheRootUsable(root: string): Promise<boolean> {
  try {
    const info = await lstat(root);
    if (!info.isDirectory()) return false;
    for (const entry of await readdir(root)) {
      if (entry.startsWith('.')) continue;
      const child = await lstat(path.join(root, entry));
      if (!child.isDirectory()) return false;
    }
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

async function canonicalForOverlap(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  const segments: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real = await realpath(current);
      return segments.length === 0 ? real : path.join(real, ...segments);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return resolved;
      }
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      segments.unshift(path.basename(current));
      current = parent;
    }
  }
}

function adoptionCommit(
  marker: string,
  content: string,
  previousContent: string | null,
): ManagedAdoptionCommit {
  const adoptionMarker: ManagedAdoptionMarkerRollback = {
    path: marker,
    content,
    previousContent,
  };
  return {
    adoptionMarker,
    rollback: () => rollbackManagedAdoptionMarker(adoptionMarker),
  };
}

export async function resolveManagedUpdate(
  runtime: ManagedLocalRuntime,
  javaSource: 'system' | 'bundled' | undefined,
  dataDir: string,
  bootstrap: string | undefined,
): Promise<ManagedUpdate | undefined> {
  if (isFixedLauncher(runtime.cliEntry, bootstrap)) return undefined;
  if (!javaSource || !runtime.serverSha256 || runtime.protocolVersion !== 1)
    return undefined;
  const dir = path.dirname(runtime.serverJar);
  const bundled = javaSource === 'bundled';
  if (runtime.source === 'colocated') {
    const root = path.dirname(path.dirname(dir));
    if (!bundled || dir !== path.join(root, 'lib', 'managed-runtime'))
      return undefined;
    try {
      const manifest = JSON.parse(
        await readFile(path.join(root, 'manifest.json'), 'utf8'),
      );
      if (
        manifest.managedLocal !== true ||
        manifest.runtime !== 'node' ||
        manifest.target !== target
      )
        return undefined;
      await access(path.dirname(root), constants.W_OK | constants.X_OK);
      return {
        dataDir,
        bundle: root,
        needsConsent: false,
        prepare: async () => {},
      };
    } catch {
      return undefined;
    }
  }
  const explicit = runtime.source === 'explicit';
  const original = process.env['QWEN_MANAGED_LOCAL_RUNTIME_DIR'];
  if (
    !explicit &&
    runtime.source !== 'installed' &&
    runtime.source !== 'fallback'
  )
    return undefined;
  const root = path.join(Storage.getGlobalQwenDir(), 'managed-runtime');
  if (!(await cacheRootUsable(root))) return undefined;
  const rootCanonical = await canonicalForOverlap(root);
  if (explicit) {
    const dirCanonical = await canonicalForOverlap(dir);
    if (
      !original ||
      !path.isAbsolute(original) ||
      (!runtime.adopted &&
        (pathContains(dirCanonical, rootCanonical) ||
          pathContains(rootCanonical, dirCanonical)))
    )
      return undefined;
    if (!runtime.adopted) {
      try {
        const dirInfo = await lstat(dir);
        if (
          !dirInfo.isDirectory() ||
          dirInfo.uid !== process.getuid?.() ||
          (dirInfo.mode & 0o022) !== 0 ||
          (await realpath(dir)) !== dir
        )
          return undefined;
        const parentDir = path.dirname(dir);
        const parentInfo = await lstat(parentDir);
        if (
          !parentInfo.isDirectory() ||
          (parentInfo.uid !== process.getuid?.() && parentInfo.uid !== 0) ||
          (parentInfo.mode & 0o022) !== 0 ||
          (await realpath(parentDir)) !== parentDir
        )
          return undefined;
      } catch {
        return undefined;
      }
    }
  }
  const source = explicit && original ? path.resolve(original) : undefined;
  let consentRequired = explicit && !runtime.adopted;
  let consentGranted = false;
  const requirement = () => {
    if (explicit) consentRequired = true;
  };
  const checkMarkerConflict = async (marker: string) => {
    const content = await readMarkerContent(marker);
    if (content !== undefined && content !== source && !consentGranted) {
      requirement();
      throw new Error(
        'Managed runtime adoption for this target version is bound to a different path. Reconfirm adoption to rebind it.',
      );
    }
    return content;
  };
  const plan: ManagedUpdate = {
    dataDir,
    explicitPath: source,
    get needsConsent() {
      return consentRequired && !consentGranted;
    },
    async recheck(runtimeTarget) {
      if (valid(runtimeTarget.runtimeVersion) !== runtimeTarget.runtimeVersion)
        throw new Error('Invalid Managed runtime version.');
      const destination = path.join(root, runtimeTarget.runtimeVersion, target);
      await verify(destination, runtimeTarget, false);
      if (source) {
        await checkMarkerConflict(path.join(destination, '.adopted-runtime'));
      }
    },
    async prepare(runtimeTarget, options) {
      if (valid(runtimeTarget.runtimeVersion) !== runtimeTarget.runtimeVersion)
        throw new Error('Invalid Managed runtime version.');
      if (options?.consent === true) consentGranted = true;
      const destination = path.join(root, runtimeTarget.runtimeVersion, target);
      if (source) {
        const sourceCanonical = await canonicalForOverlap(source);
        const destinationCanonical = await canonicalForOverlap(destination);
        if (
          pathContains(sourceCanonical, destinationCanonical) ||
          pathContains(destinationCanonical, sourceCanonical)
        )
          throw new Error('Explicit runtime overlaps the update destination.');
      }
      for (const item of [root, path.dirname(destination)]) {
        const info = await lstat(item).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        });
        if (info && !info.isDirectory())
          throw new Error('Invalid Managed cache directory.');
      }
      if (bundled) await stageBundledRuntime(dir, destination, runtimeTarget);
      else {
        await installManagedLocalRuntime(
          runtimeTarget.runtimeVersion,
          target,
          destination,
          {
            ...(runtimeTarget.serverSha256
              ? { expectedServerSha256: runtimeTarget.serverSha256 }
              : {}),
            verifyBeforePublish: (dir) => verify(dir, runtimeTarget, false),
          },
        );
        await verify(destination, runtimeTarget, false);
      }
      if (source) {
        await checkMarkerConflict(path.join(destination, '.adopted-runtime'));
      }
    },
  };
  if (source) {
    plan.commit = async (runtimeTarget) => {
      if (valid(runtimeTarget.runtimeVersion) !== runtimeTarget.runtimeVersion)
        throw new Error('Invalid Managed runtime version.');
      const destination = path.join(root, runtimeTarget.runtimeVersion, target);
      await verify(destination, runtimeTarget, false);
      const marker = path.join(destination, '.adopted-runtime');
      return withManagedAdoptionMarkerLock(marker, async () => {
        const previousContent = await checkMarkerConflict(marker);
        if (previousContent === source) return undefined;
        if (previousContent === undefined) {
          const adoptedDirectory = runtime.adopted
            ? path.dirname(runtime.serverJar)
            : undefined;
          if (
            !consentGranted &&
            !(
              runtime.adopted &&
              !consentRequired &&
              destination !== adoptedDirectory
            )
          ) {
            requirement();
            throw new Error(
              'Managed runtime adoption for this target version requires fresh consent. Reconfirm adoption to write the marker.',
            );
          }
          try {
            await writeFile(marker, source, { flag: 'wx', mode: 0o600 });
            return adoptionCommit(marker, source, null);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            const raced = await readMarkerContent(marker);
            if (raced === source) return undefined;
            if (raced === undefined) throw error;
            if (!consentGranted) {
              requirement();
              throw new Error(
                'Managed runtime adoption for this target version is bound to a different path. Reconfirm adoption to rebind it.',
              );
            }
            await writeMarkerAtomically(marker, source);
            return adoptionCommit(marker, source, raced);
          }
        }
        await writeMarkerAtomically(marker, source);
        return adoptionCommit(marker, source, previousContent);
      });
    };
  }
  return plan;
}
