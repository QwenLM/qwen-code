/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import { lstat, open, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Argv, CommandModule } from 'yargs';
import {
  isValidOssBucket,
  isValidOssPrefix,
  isValidOssRegion,
  MAX_OSS_PREFIX_BYTES,
  OssBackupStorage,
  ossCredentialsSchema,
} from '@qwen-code/serve/backup/oss.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  getMemoryBaseDir,
  USER_AUTO_MEMORY_DIRNAME,
} from '@qwen-code/qwen-code-core/memory/paths.js';
import {
  DirectoryBackupStorage,
  repositoryRoot,
} from '@qwen-code/serve/backup/directory.js';
import { BackupService } from '@qwen-code/serve/backup/engine.js';
import { exportManagedBackupStream } from '@qwen-code/serve/backup/managed.js';
import {
  isGlobalContextBackupPath,
  isSessionBackupPath,
  streamBackupFiles,
  type BackupSource,
} from '@qwen-code/serve/backup/sources.js';
import { assertManagedLocalH2PathShape } from '@qwen-code/serve/managed-local-state.js';
import { openNoFollowRegularFileForRead } from '@qwen-code/serve/no-follow-open.js';
import { resolvePersistedHistoryRuntimeBaseDir } from '@qwen-code/serve/session-runtime-base-dir.js';
import { readSettingsSnapshot } from '@qwen-code/settings/config/settings.js';
import { diagnoseBackup } from './backup-doctor.js';
import {
  PreviewPolicyError,
  previewPrune,
  type PruneRetentionPolicy,
} from './backup-prune.js';
import { restoreBackup, restoreAdvice } from './backup-restore.js';
import {
  backupStatus,
  configuredStatus,
  isHealthyBackupStatus,
  type BackupStatusResult,
} from './backup-status.js';
import { commandMetadata } from './command-metadata.js';

async function sourceRoots(needsContext: boolean) {
  const cwd = process.cwd();
  // Only ordinary creation needs context.fileName. An explicit runtime directory
  // lets other actions recover even if their original settings file is damaged.
  const settings =
    needsContext || !process.env['QWEN_RUNTIME_DIR']
      ? readSettingsSnapshot(cwd, {
          environment: process.env,
          workspaceTrusted: false,
        })
      : undefined;
  const runtimeDir = resolvePersistedHistoryRuntimeBaseDir(
    cwd,
    settings,
    process.env,
  );
  if (!runtimeDir)
    throw new Error('Runtime output directory is not configured');
  const canonical = (dir: string) =>
    realpath(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return path.resolve(dir);
    });
  return {
    roots: {
      qwenHome: await canonical(Storage.getGlobalQwenDir()),
      runtimeRoot: await canonical(runtimeDir),
      memoryRoot: await canonical(
        getMemoryBaseDir(runtimeDir, process.env, cwd),
      ),
    },
    settings,
  };
}

function contextFileNames(raw: unknown): {
  names: string[];
  dropped: string[];
} {
  const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [])
    .filter((name) => typeof name === 'string')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  const names = list.filter(isGlobalContextBackupPath);
  return {
    names: names.length ? [...new Set(names)] : ['QWEN.md', 'AGENTS.md'],
    dropped: list.filter((name) => !isGlobalContextBackupPath(name)),
  };
}

async function outsideRoots(file: string, roots: string[]) {
  if (!path.isAbsolute(file) || file.split(path.sep).includes('..'))
    throw new Error(
      `Path must be absolute and contain no ".." segments: ${file}`,
    );
  const parent = await realpath(path.dirname(file));
  if (path.relative(parent, path.dirname(file)))
    throw new Error(
      `Parent directory resolves through a symlink rather than a canonical path: ${file}`,
    );
  for (const root of roots) {
    const resolved = await realpath(root).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return root;
      },
    );
    for (const dir of [root, resolved]) {
      const rel = path.relative(dir, file);
      if (
        rel !== '..' &&
        !rel.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(rel)
      )
        throw new Error(`Path ${file} overlaps protected root ${root}`);
    }
  }
}

async function checkPrivateAncestors(file: string, uid: number) {
  const parent = path.dirname(file);
  for (let dir = parent; ; dir = path.dirname(dir)) {
    const info = await lstat(dir);
    if (
      !info.isDirectory() ||
      (info.uid !== uid && info.uid !== 0) ||
      ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0)
    )
      throw new Error('Private file has an unsafe ancestor directory');
    if (dir === path.dirname(dir)) break;
  }
}

async function privateFile(
  file: string,
  roots: string[],
  requireOwnership = false,
) {
  await outsideRoots(file, roots);
  const uid = requireOwnership
    ? process.geteuid
      ? process.geteuid()
      : undefined
    : undefined;
  if (requireOwnership) {
    if (uid === undefined)
      throw new Error('Private file checks require a POSIX environment');
    await checkPrivateAncestors(file, uid);
  }
  const leafBefore = requireOwnership ? await lstat(file) : undefined;
  const opened = await openNoFollowRegularFileForRead(file);
  if (!opened.ok)
    throw new Error(
      `Private file failed no-follow open (${opened.kind}): ${file}`,
    );
  const { handle, stat } = opened;
  let bytes: Buffer | undefined;
  let closed = false;
  try {
    if (
      leafBefore &&
      (leafBefore.dev !== stat.dev || leafBefore.ino !== stat.ino)
    )
      throw new Error('Private file identity changed before open');
    if (requireOwnership) {
      const leafAfter = await lstat(file);
      if (leafAfter.dev !== stat.dev || leafAfter.ino !== stat.ino)
        throw new Error('Private file identity changed during open');
    }
    if (stat.nlink !== 1)
      throw new Error(
        `Private file must have exactly one link (nlink=${stat.nlink}): ${file}`,
      );
    if (stat.size > 65536)
      throw new Error(
        `Private file exceeds 65536 bytes (${stat.size} bytes): ${file}`,
      );
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)
      throw new Error(
        `Private file must not grant group or other permissions (mode ${(stat.mode & 0o777).toString(8)}): ${file}`,
      );
    if (uid !== undefined && (!process.geteuid || stat.uid !== uid))
      throw new Error();
    bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const finalStat = await handle.stat();
    if (offset !== stat.size || finalStat.size !== stat.size)
      throw new Error('Private file size changed while reading');
    const result = bytes.subarray(0, offset);
    await handle.close();
    closed = true;
    return result;
  } catch (error) {
    bytes?.fill(0);
    throw error;
  } finally {
    if (!closed) await handle.close().catch(() => {});
  }
}

async function generateKey(
  file: string,
  roots: string[],
  key: Buffer,
  oss: boolean,
) {
  if (!process.geteuid)
    throw new Error('Key generation requires a POSIX environment');
  if (path.resolve(file) !== file)
    throw new Error(
      `Key generation requires a canonical absolute key-file path: ${file}`,
    );
  await outsideRoots(file, roots);
  if (oss) await checkPrivateAncestors(file, process.geteuid());
  const handle = await open(file, 'wx', 0o600);
  const created = await handle.stat();
  let written = false;
  try {
    await handle.chmod(0o600);
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.geteuid() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600 ||
      (await realpath(file)) !== file
    )
      throw new Error(
        `Generated key file failed ownership, link-count or permission checks: ${file}`,
      );
    await handle.writeFile(key);
    await handle.sync();
    const saved = await lstat(file);
    if (
      saved.dev !== stat.dev ||
      saved.ino !== stat.ino ||
      saved.nlink !== 1 ||
      saved.size !== key.length ||
      saved.mode !== stat.mode
    )
      throw new Error(
        `Generated key file changed identity or metadata during write: ${file}`,
      );
    written = true;
  } finally {
    await handle.close();
    if (!written) {
      const current = await lstat(file).catch(() => undefined);
      if (
        current &&
        current.dev === created.dev &&
        current.ino === created.ino &&
        current.size === 0
      )
        await unlink(file).catch(() => {});
    }
  }
}

function keyOptions(args: Argv) {
  return args
    .option('key-file', {
      type: 'string',
      describe:
        'Absolute path to an independently saved private 32-byte binary recovery key',
    })
    .option('oss-region', {
      type: 'string',
      describe:
        'Required for Alibaba Cloud OSS on POSIX (e.g. cn-hangzhou). The default public endpoint must allow data access for the bucket. Restrictions apply to mainland China buckets',
    })
    .option('oss-credentials-file', {
      type: 'string',
      describe:
        'Absolute path to private STS JSON (accessKeyId, accessKeySecret, securityToken); required for OSS on POSIX',
    });
}

function repositoryOptions(args: Argv) {
  return keyOptions(args).option('repository-id', {
    type: 'string',
    describe: '32 lowercase hexadecimal characters',
  });
}

function common(args: Argv) {
  return repositoryOptions(args).demandOption(['key-file', 'repository-id']);
}

type Options = {
  repositoryId: string;
  keyFile: string;
  ossRegion?: string;
  ossCredentialsFile?: string;
} & (
  | { action: 'init'; to: string; generateKey?: boolean }
  | {
      action: 'create';
      to: string;
      includeSessions?: boolean;
      managedDataDir?: string;
    }
  | { action: 'list'; from: string; stats?: boolean }
  | { action: 'prune'; from: string; policy: PruneRetentionPolicy }
  | { action: 'status'; from: string }
  | { action: 'doctor'; from: string; restoreParent?: string }
  | {
      action: 'restore';
      from: string;
      to?: string;
      managedDataDir?: string;
      id: string;
    }
);

function writeResult(result: unknown) {
  return new Promise<void>((resolve, reject) =>
    process.stdout.write(`${JSON.stringify(result)}\n`, 'utf8', (error) =>
      error ? reject(error) : resolve(),
    ),
  );
}

function statusReport(targets: readonly BackupStatusResult[]) {
  if (targets.some(({ status }) => !isHealthyBackupStatus(status)))
    process.exitCode = 1;
  return { verification: 'manifests-only' as const, targets };
}

async function run(options: Options) {
  const { action, repositoryId, keyFile, ossRegion, ossCredentialsFile } =
    options;
  const target = 'from' in options ? options.from : options.to;
  const isOssUri = typeof target === 'string' && target.startsWith('oss://');
  const oss = isOssUri ? /^oss:\/\/([^/]+)(?:\/(.*))?$/.exec(target) : null;
  if (isOssUri && (!oss || !oss[2] || oss[2].endsWith('/'))) {
    throw new Error(
      'OSS repository target must be oss://bucket/prefix with a non-empty prefix and no trailing slash',
    );
  }
  let step = 'validate repository ID and target';
  let statusTarget = false;
  try {
    step = 'validate --key-file';
    if (typeof keyFile !== 'string' || !keyFile) {
      throw new Error('Pass --key-file once with a path');
    }
    step = 'validate repository ID and target';
    if (
      typeof repositoryId !== 'string' ||
      !/^[0-9a-f]{32}$/.test(repositoryId)
    )
      throw new Error(
        'Repository ID must be 32 lowercase hexadecimal characters',
      );
    if (typeof target !== 'string')
      throw new Error('Repository directory argument is required');
    if (!oss && !path.isAbsolute(target))
      throw new Error(
        `Repository directory must be an absolute path: ${target}`,
      );
    if (!oss && (ossRegion !== undefined || ossCredentialsFile !== undefined))
      throw new Error(
        '--oss-region and --oss-credentials-file are only valid for oss:// repositories',
      );
    if (action === 'doctor' && options.restoreParent !== undefined) {
      // Rejected before the verification pass, which can read gigabytes.
      step = 'validate --restore-parent';
      const parent = options.restoreParent;
      if (typeof parent !== 'string')
        throw new Error('pass --restore-parent once.');
      // Shape before roots, but only for an argument whose form is already
      // valid: outsideRoots names a relative or ".." argument precisely, while
      // its own realpath would surface a bare ENOENT for a host directory that
      // has not been created yet — the common case on a fresh restore host.
      const shaped =
        path.isAbsolute(parent) && !parent.split(path.sep).includes('..');
      if (shaped) {
        // ENOENT and ENOTDIR are shapes the operator can fix. Any other errno
        // — an unreadable ancestor, a stale NFS handle, I/O, a name past the
        // system limit — means the directory may well exist, so the errno is
        // kept rather than replaced by a claim that it is missing.
        const stat = await lstat(parent).catch(
          (error: NodeJS.ErrnoException) => {
            if (
              error.code === 'ENOENT' ||
              error.code === 'ENOTDIR' ||
              error.code === 'ELOOP'
            )
              return undefined;
            throw error;
          },
        );
        if (!stat || (!stat.isDirectory() && !stat.isSymbolicLink()))
          throw new Error(
            `Restore parent must be an existing directory: ${parent}`,
          );
      }
      await outsideRoots(parent, []);
      // The directory being scanned has to be canonical too, or the scan would
      // refuse a symlinked root and come back as a bare "incomplete". This runs
      // after outsideRoots so a symlink in an ancestor still gets the message
      // that names which segment resolved. lstat did not follow a symlink leaf,
      // so realpath still has to report its non-shape errnos itself.
      if (shaped) {
        const resolved = await realpath(parent).catch(
          (error: NodeJS.ErrnoException) => {
            if (
              error.code === 'ENOENT' ||
              error.code === 'ENOTDIR' ||
              error.code === 'ELOOP'
            )
              return undefined;
            throw error;
          },
        );
        if (!resolved)
          throw new Error(
            `Restore parent must be an existing directory: ${parent}`,
          );
        if (path.relative(resolved, parent))
          throw new Error(
            `Restore parent must be a canonical path without symlinks: ${parent}`,
          );
      }
    }
    step = 'resolve Qwen data roots (set QWEN_RUNTIME_DIR if needed)';
    const { roots: sources, settings } = await sourceRoots(
      action === 'create' && options.managedDataDir === undefined,
    );
    // Both destination checks resolve each root. The collector follows this
    // link even when its target is outside the configured memory base.
    const protectedRoots = [
      ...Object.values(sources),
      path.join(sources.memoryRoot, USER_AUTO_MEMORY_DIRNAME),
    ];
    const excluded = oss ? [...protectedRoots] : [...protectedRoots, target];
    const managed =
      action === 'create' || action === 'restore'
        ? options.managedDataDir
        : undefined;
    step = 'validate --managed-data-dir';
    if (Array.isArray(managed)) {
      throw new Error('pass --managed-data-dir once.');
    }
    if (managed !== undefined) {
      const resolved = path.resolve(managed);
      if (managed.trim() !== managed || resolved.trim() !== resolved)
        throw new Error(
          '--managed-data-dir must not have leading or trailing whitespace because the Managed launcher trims it.',
        );
    }
    if (action === 'restore') {
      step = 'validate restore destination';
      await outsideRoots(managed ?? options.to!, excluded);
    }
    if (managed !== undefined) {
      step = 'validate absolute Managed data directory';
      if (action === 'create') {
        await outsideRoots(managed, oss ? [] : [target]);
        if (path.relative(await realpath(managed), managed))
          throw new Error(
            `Managed data directory must be a canonical path without symlinks: ${managed}`,
          );
        assertManagedLocalH2PathShape(path.resolve(managed));
      }
      protectedRoots.push(managed);
      excluded.push(managed);
    }
    let remote: OssBackupStorage | undefined;
    if (oss) {
      if (typeof ossRegion !== 'string' || !ossRegion.trim()) {
        step = 'validate OSS --oss-region';
        throw new Error();
      }
      if (
        typeof ossCredentialsFile !== 'string' ||
        !ossCredentialsFile.trim()
      ) {
        step = 'validate OSS --oss-credentials-file';
        throw new Error();
      }
      if (path.resolve(ossCredentialsFile) === path.resolve(keyFile)) {
        step = 'validate OSS credential and key file separation';
        throw new Error();
      }
      if (Buffer.byteLength(oss[2]) > MAX_OSS_PREFIX_BYTES) {
        step = `validate OSS prefix length (max ${MAX_OSS_PREFIX_BYTES} bytes)`;
        throw new Error();
      }
      if (
        !isValidOssBucket(oss[1]) ||
        !isValidOssRegion(ossRegion) ||
        !isValidOssPrefix(oss[2])
      ) {
        step = 'validate OSS bucket, --oss-region and prefix format';
        throw new Error();
      }
      statusTarget = action === 'status';
      step =
        'validate OSS location, --oss-region and private --oss-credentials-file';
      const bytes = await privateFile(ossCredentialsFile, excluded, true);
      try {
        const credentials = ossCredentialsSchema.parse(
          JSON.parse(bytes.toString()),
        );
        remote = new OssBackupStorage({
          bucket: oss[1],
          prefix: oss[2],
          region: ossRegion,
          repositoryId,
          credentials,
        });
      } finally {
        bytes.fill(0);
      }
    }
    statusTarget = action === 'status';
    step = 'read private 32-byte key file outside data and backup directories';
    const generate = action === 'init' && options.generateKey === true;
    const key = generate
      ? randomBytes(32)
      : await privateFile(keyFile, excluded, !!oss);
    let service: BackupService;
    try {
      if (oss) step = 'validate recovery key length (expected 32 bytes)';
      if (key.length !== 32)
        throw new Error(
          `Recovery key must be exactly 32 bytes (got ${key.length} bytes)`,
        );
      if (generate) {
        step =
          'create a new private key file outside data and backup directories';
        await generateKey(keyFile, excluded, key, !!oss);
        process.stderr.write(
          `Keep the recovery key even if initialization fails. Save a separate secure copy outside Qwen data and the backup repository before backing up. Repository ID: ${repositoryId}\n`,
        );
      }
      step = 'connect to backup directory';
      const directory = { directory: target, repositoryId, protectedRoots };
      const storage =
        remote ??
        (action === 'init'
          ? await DirectoryBackupStorage.create(directory)
          : await DirectoryBackupStorage.open(directory));
      step =
        action === 'init'
          ? 'initialize repository'
          : 'open repository with recovery key';
      service =
        action === 'init'
          ? await BackupService.initialize(storage, repositoryId, key)
          : await BackupService.open(storage, repositoryId, key);
    } finally {
      key.fill(0);
    }
    let result;
    switch (action) {
      case 'init':
        result = { repositoryId };
        break;
      case 'create': {
        step = managed
          ? 'export offline Managed H2 and publish snapshot'
          : 'collect backup sources and publish snapshot';
        const context = managed
          ? undefined
          : contextFileNames(settings?.merged.context?.fileName);
        if (context?.dropped.length) {
          throw new Error(
            `Unsupported context.fileName for backup: ${[...new Set(context.dropped)].join(', ')} ` +
              '(only bare .md names directly in the Qwen home directory can be archived and restored)',
          );
        }
        const snapshot = await service.createStream(
          managed
            ? exportManagedBackupStream(managed)
            : streamBackupFiles({
                ...sources,
                contextFileNames: context!.names,
                includeSessions: options.includeSessions,
              }),
        );
        result = {
          ...snapshot,
          excluded: managed
            ? ['context', 'memories', 'sessions']
            : snapshot.sources.includes('sessions' satisfies BackupSource)
              ? ['Managed']
              : ['Managed', 'sessions'],
        };
        break;
      }
      case 'doctor':
        step = 'check backup integrity';
        result = await diagnoseBackup(
          service,
          oss ? undefined : repositoryRoot(target, repositoryId),
          options.restoreParent,
        );
        if (!result.ok) process.exitCode = 1;
        break;
      case 'prune':
        step = 'preview retention from all listed manifests';
        result = await previewPrune(service, options.policy);
        break;
      case 'status':
        result = statusReport([await backupStatus(service)]);
        break;
      case 'list':
        if (options.stats === true) {
          step = 'compute logical bytes from all listed manifests';
          result = await service.listStats();
          break;
        }
        step = 'list snapshots';
        result = await service.list((id) => {
          process.stderr.write(`Skipping unreadable backup manifest: ${id}\n`);
        });
        break;
      case 'restore': {
        let fileCount = 0;
        const restoredSources = new Set<string>();
        step = `verify snapshot sources and restore to a new directory. ${restoreAdvice}`;
        const { id } = options;
        async function* files() {
          // Non-atomic restore re-invokes { managed: files } for the second pass.
          fileCount = 0;
          restoredSources.clear();
          for await (const file of service.restoreStream(id)) {
            const { source, path } = file;
            if (
              !managed &&
              !(
                (source === ('global' satisfies BackupSource) &&
                  isGlobalContextBackupPath(path)) ||
                (source === ('sessions' satisfies BackupSource) &&
                  isSessionBackupPath(path)) ||
                (source === ('user-memory' satisfies BackupSource) &&
                  path.startsWith('memories/')) ||
                (source === ('project-memory' satisfies BackupSource) &&
                  (/^projects\/[^/]+\/memory\//.test(path) ||
                    /^imported-project-memory\/[0-9a-f]{64}\//.test(path)))
              )
            )
              throw new Error(
                `Snapshot entry is not an allowed backup path (${source}): ${path}`,
              );
            fileCount++;
            restoredSources.add(source);
            yield file;
          }
        }
        const publication = managed
          ? await restoreBackup(managed, { managed: files })
          : await restoreBackup(options.to!, files());
        result = {
          publication,
          snapshotId: options.id,
          fileCount,
          sources: [...restoredSources].sort(),
        };
        break;
      }
      default:
        throw new Error('Unknown backup action');
    }
    statusTarget = false;
    step = 'write result';
    await writeResult(result);
  } catch (cause) {
    if (statusTarget) {
      await writeResult(statusReport([{ status: 'unavailable' }]));
      return;
    }
    // OSS hides transport diagnostics, which is the only thing that can carry
    // a credential or provider text. Argument validation is composed here from
    // the operator's own flags, so hiding it leaves them with no reason at all
    // — and the documented OSS command line is exactly that case.
    if (
      oss &&
      step !== 'validate --restore-parent' &&
      !(cause instanceof PreviewPolicyError)
    )
      throw new Error(`Backup failed to ${step}.`);
    if (
      action === 'status' &&
      step === 'resolve Qwen data roots (set QWEN_RUNTIME_DIR if needed)'
    ) {
      const hint = process.env['QWEN_RUNTIME_DIR']
        ? ''
        : ' (set QWEN_RUNTIME_DIR if needed)';
      throw new Error(`Backup failed to resolve Qwen data roots${hint}.`, {
        cause,
      });
    }
    const detail =
      cause instanceof Error && cause.message ? ` (${cause.message})` : '';
    throw new Error(`Backup failed to ${step}.${detail}`, { cause });
  }
}

function parsePositiveSafeInt(
  flag: string,
  value: unknown,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    !/^[1-9]\d*$/.test(value) ||
    !Number.isSafeInteger(Number(value))
  ) {
    throw new Error(`Pass ${flag} once with a positive safe integer`);
  }
  return Number(value);
}

const location = {
  type: 'string',
  demandOption: true,
  describe: 'Existing absolute directory or oss://bucket/prefix (POSIX)',
} as const;

export const backupCommand: CommandModule = {
  ...commandMetadata.backup,
  builder: (args) =>
    args
      .command(
        'init',
        'Initialize a new repository with an existing or new recovery key',
        (y) =>
          keyOptions(y)
            .demandOption('key-file')
            .option('to', location)
            .option('repository-id', {
              type: 'string',
              describe: '32 lowercase hexadecimal characters (default: random)',
            })
            .option('generate-key', {
              type: 'boolean',
              describe: 'Create a new private 32-byte key at --key-file',
            }),
        (argv) =>
          run({
            ...argv,
            action: 'init',
            repositoryId: argv.repositoryId ?? randomBytes(16).toString('hex'),
          }),
      )
      .command(
        'create',
        'Create an encrypted snapshot of ordinary data or offline Managed H2',
        (y) =>
          common(y)
            .option('to', location)
            .option('include-sessions', {
              type: 'boolean',
              describe:
                'Include complete transcript records, which may contain sensitive data',
            })
            .option('managed-data-dir', {
              type: 'string',
              requiresArg: true,
              describe:
                'Back up only stopped Managed H2 from this absolute directory',
            })
            .conflicts('include-sessions', 'managed-data-dir'),
        (argv) => run({ ...argv, action: 'create' }),
      )
      .command(
        'list',
        'List authenticated snapshots',
        (y) =>
          common(y).option('from', location).option('stats', {
            type: 'boolean',
            describe:
              'Report logical bytes, growth and total from all listed manifests; no block verification, physical usage or OSS billing estimate',
          }),
        (argv) => run({ ...argv, action: 'list' }),
      )
      .command(
        'prune',
        'Preview retention from manifests only; never delete or verify data blocks',
        (y) =>
          common(y)
            .parserConfiguration({
              'camel-case-expansion': false,
              'boolean-negation': false,
              'dot-notation': false,
            })
            .option('from', location)
            // A yargs boolean silently overwrites earlier occurrences.
            .option('dry-run', {
              demandOption: true,
              describe: 'Required once; preview only',
            })
            .option('keep-last', {
              type: 'string',
              describe:
                'Keep at least this many recent snapshots, including ties and the latest per source',
            })
            .option('keep-daily', {
              type: 'string',
              describe:
                'Keep the latest snapshot and ties in each of the N most recent populated UTC days (YYYY-MM-DD)',
            })
            .option('keep-weekly', {
              type: 'string',
              describe:
                'Keep the latest snapshot and ties in each of the N most recent populated UTC ISO weeks (YYYY-Www)',
            })
            .option('keep-monthly', {
              type: 'string',
              describe:
                'Keep the latest snapshot and ties in each of the N most recent populated UTC months (YYYY-MM)',
            }),
        (argv) => {
          if (argv._.length !== 2)
            throw new Error('Unexpected prune arguments');
          const dryRun = argv['dry-run'];
          if (dryRun !== true && dryRun !== 'true')
            throw new Error('Pass --dry-run once and only as true');
          const keepLast = parsePositiveSafeInt(
            '--keep-last',
            argv['keep-last'],
          );
          const keepDaily = parsePositiveSafeInt(
            '--keep-daily',
            argv['keep-daily'],
          );
          const keepWeekly = parsePositiveSafeInt(
            '--keep-weekly',
            argv['keep-weekly'],
          );
          const keepMonthly = parsePositiveSafeInt(
            '--keep-monthly',
            argv['keep-monthly'],
          );
          if (
            keepLast === undefined &&
            keepDaily === undefined &&
            keepWeekly === undefined &&
            keepMonthly === undefined
          )
            throw new Error(
              'Pass at least one of --keep-last, --keep-daily, --keep-weekly or --keep-monthly',
            );
          const policy: PruneRetentionPolicy = {
            ...(keepLast !== undefined ? { keepLast } : {}),
            ...(keepDaily !== undefined ? { keepDaily } : {}),
            ...(keepWeekly !== undefined ? { keepWeekly } : {}),
            ...(keepMonthly !== undefined ? { keepMonthly } : {}),
          };
          return run({
            action: 'prune',
            from: argv.from,
            repositoryId: argv['repository-id'],
            keyFile: argv['key-file'],
            ossRegion: argv['oss-region'],
            ossCredentialsFile: argv['oss-credentials-file'],
            policy,
          });
        },
      )
      .command(
        'status',
        'Summarize authenticated manifests only; use doctor to verify data blocks',
        (y) =>
          repositoryOptions(y)
            .option('from', { ...location, demandOption: false })
            .option('backup-config', {
              type: 'string',
              requiresArg: true,
              describe: 'Private owner configuration instead of --from',
            })
            .conflicts('backup-config', [
              'from',
              'repository-id',
              'key-file',
              'oss-region',
              'oss-credentials-file',
            ]),
        async ({ backupConfig, from, repositoryId, keyFile, ...args }) => {
          if (backupConfig !== undefined) {
            let targets: BackupStatusResult[];
            try {
              const { roots } = await sourceRoots(false);
              targets = await configuredStatus(backupConfig, [
                ...Object.values(roots),
                path.join(roots.memoryRoot, USER_AUTO_MEMORY_DIRNAME),
              ]);
            } catch {
              throw new Error('Cannot load private --backup-config');
            }
            await writeResult(statusReport(targets));
            return;
          }
          if (!from || !repositoryId || !keyFile)
            throw new Error(
              'Specify --from, --repository-id and --key-file or --backup-config',
            );
          await run({
            ...args,
            action: 'status',
            from,
            repositoryId,
            keyFile,
          });
        },
      )
      .command(
        'doctor',
        'Verify snapshots and report interrupted residue, read-only (residue: Linux only)',
        (y) =>
          common(y).option('from', location).option('restore-parent', {
            type: 'string',
            requiresArg: true,
            describe:
              'Absolute directory that holds restore staging: the parent of a restore destination, whether --to or --managed-data-dir (Linux only)',
          }),
        (argv) => run({ ...argv, action: 'doctor' }),
      )
      .command(
        'restore <id>',
        'Restore a snapshot into a new directory',
        (y) =>
          common(y)
            .positional('id', { type: 'string', demandOption: true })
            .option('from', location)
            .option('to', {
              type: 'string',
              requiresArg: true,
              describe: 'New absolute directory for ordinary files',
            })
            .option('managed-data-dir', {
              type: 'string',
              requiresArg: true,
              describe:
                'Import offline Managed H2 into a new absolute directory',
            })
            .conflicts('to', 'managed-data-dir')
            .check((argv) => {
              if (!argv.to && !argv['managedDataDir'])
                throw new Error('Specify --to or --managed-data-dir');
              return true;
            }),
        (argv) => run({ ...argv, action: 'restore' }),
      )
      .strict()
      .demandCommand(1),
  handler: () => {},
};
