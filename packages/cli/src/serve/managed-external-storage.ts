/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants } from 'node:fs';
import { access, lstat, mkdir, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  parseManagedContextBoot,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import { publisherFields } from './managed-shell-publisher.js';
import { realpathDeepestExisting } from './managed-runtime-tool-executor.js';
import { MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST } from './managed-extension-profile.js';
import {
  EXTERNAL_SHELL_CAPABILITY_DIGEST,
  isWorkspaceToolCapability,
} from './managed-workspace-activation.js';

const INVALID = 'Managed Runtime external storage admission failed.';
const directories = new WeakMap<ManagedExternalContextBoot, string>();
const identifier = /^[A-Za-z0-9._-]{1,128}$/;
// Boot-envelope identity (provisionRequestId, runtimeIncarnation) follows the
// wider managed identifier rule, colons included.
const bootIdentifier = /^[A-Za-z0-9._:-]{1,128}$/;

export type ManagedExternalStorage =
  | {
      readonly kind: 'external';
      readonly physicalKey: string;
      readonly aliasPath: string;
      readonly mountRoot: string;
      readonly registrationRevision: number;
    }
  | {
      // Sandbox-owned storage: the registration lives in the trusted boot
      // envelope itself, so there is no physicalKey/aliasPath journal to
      // cross-check. Identity is fenced against the boot document instead.
      readonly kind: 'ephemeral';
      readonly workspaceId: string;
      readonly mountRoot: string;
      readonly registrationRevision: number;
      readonly provisionRequestId: string;
      readonly runtimeIncarnation: string;
    };

export interface ManagedExternalContextBoot extends ManagedContextBoot {
  readonly storage: ManagedExternalStorage;
}

function canonicalPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 2048 &&
    value.startsWith('/') &&
    value !== '/' &&
    path.posix.normalize(value) === value &&
    value
      .slice(1)
      .split('/')
      .every((part) => identifier.test(part) && part !== '.' && part !== '..')
  );
}

function parseStorage(value: unknown): ManagedExternalStorage {
  if (
    value &&
    typeof value === 'object' &&
    (value as Record<string, unknown>)['kind'] === 'ephemeral'
  ) {
    return parseEphemeralStorage(value);
  }
  const storage = publisherFields(value, [
    'kind',
    'physicalKey',
    'aliasPath',
    'mountRoot',
    'registrationRevision',
  ]);
  if (
    storage['kind'] !== 'external' ||
    typeof storage['physicalKey'] !== 'string' ||
    !identifier.test(storage['physicalKey']) ||
    !canonicalPath(storage['aliasPath']) ||
    !canonicalPath(storage['mountRoot']) ||
    !Number.isSafeInteger(storage['registrationRevision']) ||
    (storage['registrationRevision'] as number) < 1
  )
    throw new Error(INVALID);
  return Object.freeze(storage) as unknown as ManagedExternalStorage;
}

function parseEphemeralStorage(value: unknown): ManagedExternalStorage {
  const storage = publisherFields(value, [
    'kind',
    'workspaceId',
    'mountRoot',
    'registrationRevision',
    'provisionRequestId',
    'runtimeIncarnation',
  ]);
  if (
    typeof storage['workspaceId'] !== 'string' ||
    !identifier.test(storage['workspaceId']) ||
    !canonicalPath(storage['mountRoot']) ||
    !Number.isSafeInteger(storage['registrationRevision']) ||
    (storage['registrationRevision'] as number) < 1 ||
    typeof storage['provisionRequestId'] !== 'string' ||
    !bootIdentifier.test(storage['provisionRequestId']) ||
    typeof storage['runtimeIncarnation'] !== 'string' ||
    !bootIdentifier.test(storage['runtimeIncarnation'])
  )
    throw new Error(INVALID);
  return Object.freeze(storage) as unknown as ManagedExternalStorage;
}

async function privateDirectory(directory: string): Promise<void> {
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o7777) !== 0o700 ||
    (await realpath(directory)) !== directory
  )
    throw new Error(INVALID);
}

/** The adapter supplies this private sibling file from its registration journal. */
export async function readManagedExternalBoot(
  value: unknown,
  bootPath: string,
): Promise<ManagedExternalContextBoot> {
  try {
    const object = value as Record<string, unknown>;
    const { storage: rawStorage, ...context } = object;
    const boot = parseManagedContextBoot(context);
    const storage = parseStorage(rawStorage);
    // A resident external Workspace is shared across Sessions, so its boot is
    // workspace-isolated; a single-Session external boot stays session-isolated.
    // Both are admitted on this external boot path only — plain v1 boots keep
    // the session requirement in the worker. The substitution fences below
    // (mount root, capability digest, registration identity) are unchanged.
    if (
      (boot.isolationClass !== 'session' &&
        boot.isolationClass !== 'workspace') ||
      boot.mountRoot !== storage.mountRoot ||
      !(
        isWorkspaceToolCapability(boot.capabilityDigest) ||
        (boot.capabilityDigest ===
          MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST &&
          boot.managedExtensions?.mode === 'developer-process-group')
      )
    )
      throw new Error(INVALID);
    // The external Shell lane drains one worker's foreground captures before
    // its storage may be released, so it is session-isolated over durable
    // registered storage: neither a shared worker nor a sandbox-owned
    // directory can produce that proof.
    if (
      boot.capabilityDigest === EXTERNAL_SHELL_CAPABILITY_DIGEST &&
      (boot.isolationClass !== 'session' || storage.kind !== 'external')
    )
      throw new Error(INVALID);
    // The external Shell lane drains one worker's foreground captures before
    // its storage may be released, so it is session-isolated over durable
    // registered storage: neither a shared worker nor a sandbox-owned
    // directory can produce that proof.
    if (
      boot.capabilityDigest === EXTERNAL_SHELL_CAPABILITY_DIGEST &&
      (boot.isolationClass !== 'session' || storage.kind !== 'external')
    )
      throw new Error(INVALID);
    const directory = path.dirname(bootPath);
    if (
      directory === boot.mountRoot ||
      directory.startsWith(boot.mountRoot + '/')
    )
      throw new Error(INVALID);
    await privateDirectory(directory);
    if (storage.kind === 'ephemeral') {
      // Sandbox-owned storage carries no adapter journal: its identity is
      // the trusted boot envelope itself, so fence the storage member
      // against the boot's workspace, provision request and incarnation
      // instead of the registration.json cross-check below.
      if (
        storage.workspaceId !== boot.workspaceId ||
        storage.provisionRequestId !== boot.provisionRequestId ||
        storage.runtimeIncarnation !== boot.runtimeIncarnation
      )
        throw new Error(INVALID);
      const admittedEphemeral = Object.freeze({ ...boot, storage });
      directories.set(admittedEphemeral, directory);
      return admittedEphemeral;
    }
    const handle = await open(
      path.join(directory, 'registration.json'),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o7777) !== 0o600 ||
        stat.size > 16 * 1024
      )
        throw new Error(INVALID);
      const bytes = Buffer.alloc(16 * 1024 + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead > 16 * 1024) throw new Error(INVALID);
      const registration = publisherFields(
        JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(
            bytes.subarray(0, bytesRead),
          ),
        ),
        [
          'providerId',
          'physicalKey',
          'aliasPath',
          'mountRoot',
          'registrationRevision',
        ],
      );
      // Corresponds to the registration DTO's identity + alias. Provider identity
      // is supplied by the adapter's trusted journal, never inferred from a sandbox.
      if (
        typeof registration['providerId'] !== 'string' ||
        !identifier.test(registration['providerId']) ||
        ['physicalKey', 'aliasPath', 'mountRoot', 'registrationRevision'].some(
          (key) =>
            registration[key] !==
            (storage as unknown as Record<string, unknown>)[key],
        )
      )
        throw new Error(INVALID);
    } finally {
      await handle.close();
    }
    const admitted = Object.freeze({ ...boot, storage });
    directories.set(admitted, directory);
    return admitted;
  } catch {
    throw new Error(INVALID);
  }
}

export async function activateManagedExternalStorage(
  boot: ManagedExternalContextBoot,
): Promise<{
  directory: string;
  verify: () => Promise<void>;
}> {
  try {
    const directory = directories.get(boot);
    if (
      !directory ||
      process.platform === 'win32' ||
      (await realpathDeepestExisting(boot.mountRoot)) !== boot.mountRoot
    )
      throw new Error(INVALID);
    await mkdir(boot.mountRoot, { recursive: true, mode: 0o700 });
    const verify = async () => {
      await privateDirectory(boot.mountRoot);
      await access(
        boot.mountRoot,
        constants.R_OK | constants.W_OK | constants.X_OK,
      );
    };
    await verify();
    return { directory, verify };
  } catch {
    throw new Error(INVALID);
  }
}
