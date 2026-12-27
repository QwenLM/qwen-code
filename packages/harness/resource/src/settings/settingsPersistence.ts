/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { parse, stringify } from 'comment-json';
import { lockSync } from 'proper-lockfile';
import {
  publishSettingsFileInvalidation,
  publishSettingsFileWrite,
} from './settingsWriteEvents.js';

const LOCK_STALE_MS = 10_000;
const LOCK_UPDATE_MS = 5_000;
const LOCK_WAIT_TIMEOUT_MS = 3_000;
const LOCK_WAIT_MIN_MS = 10;
const LOCK_WAIT_MAX_MS = 100;
const WINDOWS_RENAME_RETRY_MS = 50;
const WINDOWS_RENAME_ATTEMPTS = 4;
const TEMP_FILE_ATTEMPTS = 3;
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const activeMutations = new Set<string>();

const IGNORABLE_FSYNC_ERRORS = new Set([
  'EINVAL',
  'ENOTSUP',
  'EPERM',
  'ENOSYS',
]);
const RETRYABLE_WINDOWS_RENAME_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);

export type SettingsFileMutation = (
  latest: Record<string | symbol, unknown>,
) => boolean;

export interface SettingsWriteResult {
  changed: boolean;
  originalSettings: Record<string, unknown>;
  rawJson: string;
  /** Identifies the Resource event emitted for this successful write. */
  writeId?: string;
}

export interface SettingsMutationOptions {
  newFileMode?: number;
  /** Trusted root supplied by the owner of the settings scope. */
  writeRoot?: string;
  /** Other settings files that this scope must never target. */
  protectedPaths?: readonly string[];
  onInfrastructureError?: (
    stage: 'lock-compromised' | 'unlock',
    path: string,
    error: unknown,
  ) => void;
}

function errorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function reportInfrastructureFailure(
  stage: 'lock-compromised' | 'unlock',
  logicalPath: string,
  error: unknown,
  options: SettingsMutationOptions,
): void {
  try {
    options.onInfrastructureError?.(stage, logicalPath, error);
  } catch {
    // Diagnostics cannot turn a committed write into a reported failure.
  }
}

function stripBOM(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function toPlainJsonValue<T = unknown>(
  value: unknown,
  ancestors: WeakSet<object> = new WeakSet<object>(),
): T {
  if (typeof value !== 'object' || value === null) return value as T;
  if (ancestors.has(value))
    throw new TypeError('Settings values must not contain circular references');
  ancestors.add(value);
  try {
    if (Array.isArray(value))
      return value.map((entry) => toPlainJsonValue(entry, ancestors)) as T;
    if (Object.prototype.toString.call(value) !== '[object Object]')
      throw new TypeError('Settings values must contain only JSON objects');
    return Object.fromEntries(
      Object.getOwnPropertyNames(value).map((key) => [
        key,
        toPlainJsonValue((value as Record<string, unknown>)[key], ancestors),
      ]),
    ) as T;
  } finally {
    ancestors.delete(value);
  }
}

function waitSynchronously(milliseconds: number): void {
  if (milliseconds <= 0) return;
  Atomics.wait(WAIT_BUFFER, 0, 0, milliseconds);
}

function randomLockWait(): number {
  return (
    LOCK_WAIT_MIN_MS +
    Math.floor(Math.random() * (LOCK_WAIT_MAX_MS - LOCK_WAIT_MIN_MS + 1))
  );
}

function acquireSettingsLock(
  target: ReturnType<typeof prepareWriteTarget>,
  options: SettingsMutationOptions,
): () => void {
  const deadline = performance.now() + LOCK_WAIT_TIMEOUT_MS;
  // 创建、续期或移除锁之前，确认父目录仍是最初校验的目录。
  const checkParent = () => {
    if (!target.hasSameParent()) throw settingsTargetChanged();
  };
  const lockFs = {
    ...fs,
    mkdirSync: (...args: Parameters<typeof fs.mkdirSync>) => {
      checkParent();
      return fs.mkdirSync(...args);
    },
    rmdirSync: (...args: Parameters<typeof fs.rmdirSync>) => {
      checkParent();
      return fs.rmdirSync(...args);
    },
    utimesSync: (...args: Parameters<typeof fs.utimesSync>) => {
      checkParent();
      if (!lstatIfExists(String(args[0]))?.isDirectory()) {
        throw settingsTargetChanged();
      }
      return fs.utimesSync(...args);
    },
  };
  while (true) {
    target.revalidate(false);
    try {
      return lockSync(target.target, {
        fs: lockFs,
        realpath: false,
        retries: 0,
        stale: LOCK_STALE_MS,
        update: LOCK_UPDATE_MS,
        onCompromised: (error) => {
          reportInfrastructureFailure(
            'lock-compromised',
            target.target,
            error,
            options,
          );
        },
      });
    } catch (error) {
      if (errorCode(error) !== 'ELOCKED') throw error;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      waitSynchronously(Math.min(randomLockWait(), remaining));
    }
  }
}

function lstatIfExists(filePath: string): fs.BigIntStats | undefined {
  return fs.lstatSync(filePath, { bigint: true, throwIfNoEntry: false });
}

function resolveWriteTarget(logicalPath: string, links = 0): string {
  try {
    return fs.realpathSync.native(logicalPath);
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    // 新文件也需要确定实际写入位置。先解析父目录，再沿悬空链接定位将创建的文件。
    const parent = path.dirname(logicalPath);
    if (parent === logicalPath) throw error;
    const resolvedParent = resolveWriteTarget(parent, links);
    const candidate = path.join(resolvedParent, path.basename(logicalPath));
    if (!lstatIfExists(candidate)?.isSymbolicLink()) return candidate;
    if (links >= 40) {
      throw Object.assign(new Error('Settings symlink chain is too deep'), {
        code: 'ELOOP',
      });
    }
    return resolveWriteTarget(
      path.resolve(resolvedParent, fs.readlinkSync(candidate)),
      links + 1,
    );
  }
}

function isWithinRoot(root: string, filePath: string): boolean {
  const relative = path.relative(root, filePath);
  return (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function sameFileIdentity(left?: fs.BigIntStats, right?: fs.BigIntStats): boolean {
  if (!left || !right) return left === right;
  return left.dev === right.dev && left.ino === right.ino;
}

function sameFileRevision(left?: fs.BigIntStats, right?: fs.BigIntStats): boolean {
  // 原地编辑会保留文件身份，因此还需要比较时间戳和大小。
  return (
    sameFileIdentity(left, right) &&
    left?.mtimeNs === right?.mtimeNs &&
    left?.ctimeNs === right?.ctimeNs &&
    left?.size === right?.size
  );
}

function settingsTargetChanged() {
  return Object.assign(new Error('Settings target changed during the write'), {
    code: 'EAGAIN',
  });
}

function inspectWriteTarget(
  logicalPath: string,
  options: SettingsMutationOptions,
) {
  const root =
    options.writeRoot && resolveWriteTarget(path.resolve(options.writeRoot));
  // 创建目录用的是逻辑配置路径解析出的父目录，锁和临时文件放在最终目标旁边。
  // 因此，这两个父目录都需要校验。
  const logicalParent = resolveWriteTarget(path.dirname(logicalPath));
  const target = resolveWriteTarget(logicalPath);
  const parent = path.dirname(target);
  const file = lstatIfExists(target);
  if (file && !file.isFile()) {
    throw Object.assign(new Error('Settings target is not a regular file'), {
      code: 'EINVAL',
    });
  }
  if (
    (root &&
      (!isWithinRoot(root, logicalParent) || !isWithinRoot(root, parent))) ||
    options.protectedPaths?.some((protectedPath) => {
      const resolved = resolveWriteTarget(path.resolve(protectedPath));
      // 比较文件身份也能识别指向受保护文件的硬链接。
      return (
        path.relative(resolved, target) === '' ||
        (file && sameFileIdentity(file, lstatIfExists(resolved)))
      );
    })
  ) {
    throw Object.assign(new Error('Settings target is outside its write scope'), {
      code: 'EACCES',
    });
  }
  return {
    root,
    logicalParent,
    target,
    file,
    directory: lstatIfExists(parent),
  };
}

function assertSameTarget(
  current: ReturnType<typeof inspectWriteTarget>,
  expected: ReturnType<typeof inspectWriteTarget>,
  checkFile: boolean,
): void {
  if (
    current.root !== expected.root ||
    current.logicalParent !== expected.logicalParent ||
    current.target !== expected.target ||
    (checkFile && !sameFileRevision(current.file, expected.file)) ||
    (expected.directory &&
      !sameFileIdentity(current.directory, expected.directory))
  ) {
    throw settingsTargetChanged();
  }
}

function prepareWriteTarget(
  logicalPath: string,
  options: SettingsMutationOptions,
  createDirectory = true,
) {
  let prepared = inspectWriteTarget(logicalPath, options);
  // Create only the logical config directory, as before. A dangling file link
  // whose destination has no parent remains an error.
  if (createDirectory && !lstatIfExists(prepared.logicalParent)) {
    fs.mkdirSync(prepared.logicalParent, { recursive: true });
    const afterMkdir = inspectWriteTarget(logicalPath, options);
    assertSameTarget(afterMkdir, prepared, false);
    prepared = afterMkdir;
  }
  if (!prepared.directory?.isDirectory()) {
    throw Object.assign(
      new Error('Settings target directory is missing or invalid'),
      { code: 'ENOENT' },
    );
  }
  const parent = path.dirname(prepared.target);
  const writeTarget = {
    ...prepared,
    hasSameParent: () => sameFileIdentity(lstatIfExists(parent), prepared.directory),
    revalidate(checkFile = true) {
      const latest = inspectWriteTarget(logicalPath, options);
      assertSameTarget(latest, writeTarget, checkFile);
      // 加锁阶段允许采用同一目标的较新版本。读取后，提交时必须与该版本一致。
      if (!checkFile) writeTarget.file = latest.file;
    },
  };
  return writeTarget;
}

function readWriteTarget(target: ReturnType<typeof prepareWriteTarget>): string {
  if (!target.file) return '{}\n';
  const flags =
    process.platform === 'win32'
      ? fs.constants.O_RDONLY
      : fs.constants.O_RDONLY |
        fs.constants.O_NONBLOCK |
        (fs.constants.O_NOFOLLOW ?? 0);
  const descriptor = fs.openSync(target.target, flags);
  try {
    // 读取前校验已打开的文件，确认它仍是先前检查过的目标。
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || !sameFileRevision(opened, target.file)) {
      throw settingsTargetChanged();
    }
    return fs.readFileSync(descriptor, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

function createTemporaryFile(
  targetPath: string,
  mode: number,
): { descriptor: number; temporaryPath: string } {
  const directory = path.dirname(targetPath);
  const basename = path.basename(targetPath);
  let lastError: unknown;

  for (let attempt = 0; attempt < TEMP_FILE_ATTEMPTS; attempt += 1) {
    const temporaryPath = path.join(
      directory,
      `.${basename}.tmp.${process.pid}.${randomUUID()}`,
    );
    try {
      if (process.platform === 'win32' && lstatIfExists(temporaryPath)) {
        continue;
      }
      return {
        descriptor: fs.openSync(temporaryPath, 'wx', mode),
        temporaryPath,
      };
    } catch (error) {
      lastError = error;
      if (errorCode(error) !== 'EEXIST') throw error;
    }
  }

  throw lastError ?? new Error('Unable to allocate a temporary settings file');
}

function flushFile(descriptor: number): void {
  try {
    fs.fsyncSync(descriptor);
  } catch (error) {
    if (!IGNORABLE_FSYNC_ERRORS.has(errorCode(error) ?? '')) throw error;
  }
}

function renameTemporaryFile(
  temporaryPath: string,
  target: ReturnType<typeof prepareWriteTarget>,
): void {
  const attempts = process.platform === 'win32' ? WINDOWS_RENAME_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // 每次重命名前都复核目标，Windows 等待重试后也一样。
    target.revalidate();
    try {
      fs.renameSync(temporaryPath, target.target);
      return;
    } catch (error) {
      const retryable =
        process.platform === 'win32' &&
        RETRYABLE_WINDOWS_RENAME_ERRORS.has(errorCode(error) ?? '') &&
        attempt + 1 < attempts;
      if (!retryable) throw error;
      waitSynchronously(WINDOWS_RENAME_RETRY_MS);
    }
  }
}

function writeFileAtomicSync(
  target: ReturnType<typeof prepareWriteTarget>,
  content: string,
  newFileMode = 0o666,
): void {
  target.revalidate();
  const existingMode = target.file
    ? Number(target.file.mode & 0o7777n)
    : undefined;
  const { descriptor, temporaryPath } = createTemporaryFile(
    target.target,
    existingMode ?? newFileMode,
  );
  let descriptorOpen = true;
  let committed = false;

  try {
    target.revalidate();
    fs.writeFileSync(descriptor, content, 'utf8');
    if (existingMode !== undefined && process.platform !== 'win32') {
      fs.fchmodSync(descriptor, existingMode);
    }
    flushFile(descriptor);
    fs.closeSync(descriptor);
    descriptorOpen = false;
    renameTemporaryFile(temporaryPath, target);
    committed = true;
  } finally {
    if (descriptorOpen) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Preserve the original write error; cleanup continues below.
      }
    }
    if (!committed) {
      try {
        // 父目录被替换后，同一个路径可能已经指向另一个文件。
        if (target.hasSameParent()) {
          fs.unlinkSync(temporaryPath);
        }
      } catch {
        // Cleanup is best-effort and cannot replace the persistence error.
      }
    }
  }
}

/** Atomically replace a scoped settings document with already serialized content. */
export function writeScopedSettingsFile(
  filePath: string,
  content: string,
  options: SettingsMutationOptions & { writeRoot: string },
): void {
  writeFileAtomicSync(
    prepareWriteTarget(path.resolve(filePath), options, false),
    content,
    options.newFileMode,
  );
}

/** 供调用方预检写入范围，实际写入时还会复核目标。 */
export function canWriteScopedSettingsFile(
  filePath: string,
  options: SettingsMutationOptions & { writeRoot: string },
): boolean {
  try {
    const { directory, target, logicalParent } = inspectWriteTarget(
      path.resolve(filePath),
      options,
    );
    return directory?.isDirectory() ?? path.dirname(target) === logicalParent;
  } catch {
    return false;
  }
}

export function mutateSettingsFile(
  logicalPath: string,
  mutation: SettingsFileMutation,
  options: SettingsMutationOptions = {},
): SettingsWriteResult {
  // 设置源按逻辑路径接收事件。指向同一实际路径的符号链接共用一把锁。
  const normalizedPath = path.resolve(logicalPath);
  const target = prepareWriteTarget(normalizedPath, options);
  const lockPath = target.target;
  if (activeMutations.has(lockPath)) {
    const error = new Error('Reentrant settings mutation is not allowed');
    (error as NodeJS.ErrnoException).code = 'ELOCKED';
    throw error;
  }

  activeMutations.add(lockPath);
  let release: (() => void) | undefined;
  let sourceUpdated = false;

  try {
    release = acquireSettingsLock(target, options);
    target.revalidate(false);
    const exists = target.file !== undefined;
    const rawJson = readWriteTarget(target);
    let parsed: unknown;
    try {
      parsed = parse(stripBOM(rawJson));
    } catch {
      const error = new SyntaxError('Settings file contains invalid JSON.');
      (error as NodeJS.ErrnoException).code = 'EINVAL';
      throw error;
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      const error = new Error('Settings file must contain a JSON object');
      (error as NodeJS.ErrnoException).code = 'EINVAL';
      throw error;
    }

    const latest = parsed as Record<string | symbol, unknown>;
    const changed = mutation(latest);
    if (!changed) {
      target.revalidate();
      publishSettingsFileWrite(
        normalizedPath,
        exists ? rawJson : undefined,
        false,
      );
      sourceUpdated = true;
      return {
        changed: false,
        originalSettings: toPlainJsonValue(latest),
        rawJson,
      };
    }

    const nextRawJson = stringify(latest, null, 2);
    writeFileAtomicSync(target, nextRawJson, options.newFileMode);
    const writeId = randomUUID();
    publishSettingsFileWrite(normalizedPath, nextRawJson, true, writeId);
    sourceUpdated = true;
    return {
      changed: true,
      originalSettings: toPlainJsonValue(latest),
      rawJson: nextRawJson,
      writeId,
    };
  } finally {
    if (!sourceUpdated) publishSettingsFileInvalidation(normalizedPath);
    if (release) {
      try {
        release();
      } catch (error) {
        reportInfrastructureFailure('unlock', normalizedPath, error, options);
      }
    }
    activeMutations.delete(lockPath);
  }
}
