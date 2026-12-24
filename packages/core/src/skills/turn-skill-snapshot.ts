/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { realpathNearestExisting } from '../utils/paths.js';
import { parseAgentPluginSkill } from '../extension/agent-plugins-v1/skills.js';
import { parseSkillContent } from './skill-load.js';
import { SkillActivationRegistry } from './skill-activation.js';
import type { SkillManager } from './skill-manager.js';
import {
  acquireSharedExtensionPackage,
  UnsupportedExtensionPackageError,
  type SharedExtensionPackageLease,
} from './turn-extension-package-cache.js';
import type { SkillConfig } from './types.js';

const MAX_ENTRIES = 4096;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 32;

export interface TurnSkillConfig extends SkillConfig {
  readonly sourceFilePath: string;
}

export interface TurnSkillSnapshot {
  readonly version: 1;
  readonly id: string;
  readonly digest: string;
  readonly skills: readonly TurnSkillConfig[];
}

export interface TurnSkillSnapshotLease {
  readonly snapshot: TurnSkillSnapshot;
  dispose(): Promise<void>;
}

interface SnapshotView {
  snapshot: TurnSkillSnapshot;
  activations: Map<string, SkillActivationRegistry>;
}

const activeView = new AsyncLocalStorage<SnapshotView>();

export function runWithTurnSkillSnapshot<T>(
  snapshot: TurnSkillSnapshot,
  task: () => T,
): T {
  return activeView.run({ snapshot, activations: new Map() }, task);
}

export function getTurnSkillSnapshot(): TurnSkillSnapshot | undefined {
  return activeView.getStore()?.snapshot;
}

// A nonblocking hook can outlive the prompt promise and even its Session's
// notification registry. Keep the originating files until the actual task settles.
const backgroundWork = new WeakMap<TurnSkillSnapshot, number>();

export function holdTurnResourcesFor<T>(task: Promise<T>): Promise<T> {
  const snapshot = getTurnSkillSnapshot();
  if (!snapshot) return task;
  backgroundWork.set(snapshot, (backgroundWork.get(snapshot) ?? 0) + 1);
  return task.finally(() => {
    const remaining = (backgroundWork.get(snapshot) ?? 1) - 1;
    if (remaining) backgroundWork.set(snapshot, remaining);
    else backgroundWork.delete(snapshot);
  });
}

export function hasTurnResourceWork(snapshot: TurnSkillSnapshot): boolean {
  return backgroundWork.has(snapshot);
}

export function getSkillSource(skill: SkillConfig): SkillConfig {
  if ('sourceFilePath' in skill && typeof skill.sourceFilePath === 'string') {
    return { ...skill, filePath: skill.sourceFilePath };
  }
  return skill;
}

interface PackagePermissionAlias {
  readonly targetRoot: string;
  readonly sourceRoot: string;
  readonly disabledSkillDirs: ReadonlySet<string>;
}

// Scope shared package permission aliases to the exact snapshot that leased them.
const packageAliases = new WeakMap<
  TurnSkillSnapshot,
  readonly PackagePermissionAlias[]
>();

function relativeWithin(parent: string, target: string): string | undefined {
  const relative = path.relative(parent, target);
  if (
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  ) {
    return relative;
  }
  return undefined;
}

/** Treat a staged copy as an alias of its source in file permission rules. */
export function getTurnSkillSourcePath(filePath: string): string | undefined {
  const snapshot = getTurnSkillSnapshot();
  if (!snapshot) return undefined;
  for (const skill of snapshot.skills) {
    const relative = relativeWithin(path.dirname(skill.filePath), filePath);
    if (relative !== undefined) {
      // Staging creates regular files under a canonical root. If the actual
      // destination changed, evaluate it under the usual file policy instead
      // of transferring the original Skill's access to a different file.
      if (realpathNearestExisting(filePath) !== filePath) return undefined;
      return path.join(path.dirname(skill.sourceFilePath), relative);
    }
  }
  for (const alias of packageAliases.get(snapshot) ?? []) {
    const relative = relativeWithin(alias.targetRoot, filePath);
    if (relative !== undefined) {
      if (realpathNearestExisting(filePath) !== filePath) return undefined;
      for (const disabledDir of alias.disabledSkillDirs) {
        if (relativeWithin(disabledDir, filePath) !== undefined) {
          return undefined;
        }
      }
      return path.join(alias.sourceRoot, relative);
    }
  }
  return undefined;
}

export function getTurnSkillActivation(
  projectRoot: string,
  manager: Pick<SkillManager, 'getCachedSkills'>,
): SkillActivationRegistry | undefined {
  const view = activeView.getStore();
  if (!view) return undefined;
  let registry = view.activations.get(projectRoot);
  if (!registry) {
    const pinnedNames = new Set(
      view.snapshot.skills.map((skill) => skill.name),
    );
    const bundled = (manager.getCachedSkills('bundled') ?? []).filter(
      (skill) => !pinnedNames.has(skill.name),
    );
    registry = new SkillActivationRegistry(
      [...view.snapshot.skills, ...bundled].filter(
        (skill) => skill.paths?.length && !skill.disableModelInvocation,
      ),
      projectRoot,
    );
    view.activations.set(projectRoot, registry);
  }
  return registry;
}

function skillMetadata(skill: SkillConfig) {
  return {
    body: skill.body.trim(),
    description: skill.description,
    allowedTools: skill.allowedTools,
    hooks: skill.hooks,
    model: skill.model,
    argumentHint: skill.argumentHint,
    whenToUse: skill.whenToUse,
    disableModelInvocation: skill.disableModelInvocation === true,
    userInvocable: skill.userInvocable,
    paths: skill.paths,
    priority: skill.priority,
  };
}

type FileStamp = {
  dev: number;
  ino: number;
  mode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

function fileStamp(stat: FileStamp): FileStamp {
  const { dev, ino, mode, size, mtimeMs, ctimeMs } = stat;
  return { dev, ino, mode, size, mtimeMs, ctimeMs };
}

/**
 * Captures files outside the live discovery roots. Consumers must keep the
 * lease until native use has settled and must never create one from a public
 * request payload or a client-supplied file path.
 */
export async function prepareTurnSkillSnapshot(
  skills: readonly SkillConfig[],
  options?: {
    signal?: AbortSignal;
    expectedDigest?: string;
    baseDirectory?: string;
    packageCacheDirectory?: string;
    pinExtensionPackages?: boolean;
    maxPackageBytes?: number;
    maxPackageEntries?: number;
    maxRetainedPackages?: number;
    skillManager?: Pick<SkillManager, 'parseSkillContent'>;
  },
): Promise<TurnSkillSnapshotLease> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const selected = structuredClone(skills);
  const base = options?.baseDirectory ?? tmpdir();
  if (options?.baseDirectory)
    await fs.mkdir(base, { recursive: true, mode: 0o700 });
  const directory = await fs.mkdtemp(
    path.join(await fs.realpath(base), 'qwen-turn-skills-'),
  );
  const sourceStamps = new Map<string, FileStamp>();
  let entries = 0;
  let bytes = 0;
  const acquiredPackages = new Map<
    string,
    SharedExtensionPackageLease | null
  >();
  const packageEnabledSkillDirs = new Map<string, Set<string>>();

  async function releaseAcquiredPackages(): Promise<void> {
    const releases: Array<Promise<void>> = [];
    for (const lease of acquiredPackages.values()) {
      if (lease) releases.push(lease.release());
    }
    acquiredPackages.clear();
    const results = await Promise.allSettled(releases);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (rejected) throw rejected.reason;
  }

  async function resolveDirectSkillRelativePath(
    declaredPackageRoot: string,
    realPackageRoot: string,
    originalDirectory: string,
  ): Promise<string | undefined> {
    const lexicalRel = relativeWithin(
      path.resolve(declaredPackageRoot),
      path.resolve(originalDirectory),
    );
    if (!lexicalRel) return undefined;
    // Reject any symlinked segment between the package root and skill dir
    // (including a legacy linked `skills/` directory, even when internal).
    let cursor = realPackageRoot;
    for (const segment of lexicalRel.split(path.sep)) {
      cursor = path.join(cursor, segment);
      const info = await fs.lstat(cursor);
      if (info.isSymbolicLink() || !info.isDirectory()) return undefined;
    }
    if (
      (await fs.realpath(cursor)) !== (await fs.realpath(originalDirectory))
    ) {
      return undefined;
    }
    return lexicalRel;
  }

  async function tryAcquirePackageLease(
    original: SkillConfig,
    originalDirectory: string,
  ): Promise<
    { lease: SharedExtensionPackageLease; relSkillDir: string } | undefined
  > {
    if (
      !options?.pinExtensionPackages ||
      original.level !== 'extension' ||
      !original.extensionPackageRoot
    ) {
      return undefined;
    }
    let realPackageRoot: string;
    let relSkillDir: string | undefined;
    try {
      const rootInfo = await fs.lstat(original.extensionPackageRoot);
      if (rootInfo.isSymbolicLink()) return undefined;
      realPackageRoot = await fs.realpath(original.extensionPackageRoot);
      relSkillDir = await resolveDirectSkillRelativePath(
        original.extensionPackageRoot,
        realPackageRoot,
        originalDirectory,
      );
    } catch {
      return undefined;
    }
    if (!relSkillDir) return undefined;

    if (!acquiredPackages.has(realPackageRoot)) {
      const cacheDirectory =
        options.packageCacheDirectory ??
        path.join(base, 'turn-extension-packages');
      try {
        const lease = await acquireSharedExtensionPackage(realPackageRoot, {
          cacheDirectory,
          signal,
          maxPackageBytes: options.maxPackageBytes,
          maxPackageEntries: options.maxPackageEntries,
          maxRetainedPackages: options.maxRetainedPackages,
        });
        acquiredPackages.set(realPackageRoot, lease);
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof UnsupportedExtensionPackageError) {
          acquiredPackages.set(realPackageRoot, null);
        } else {
          throw error;
        }
      }
    }
    const lease = acquiredPackages.get(realPackageRoot);
    if (!lease) return undefined;
    return { lease, relSkillDir };
  }

  async function copyTree(
    source: string,
    target: string,
    root: string,
    files: Map<string, string>,
    depth: number,
  ) {
    signal?.throwIfAborted();
    if (++entries > MAX_ENTRIES || depth > MAX_DEPTH) {
      throw new Error('Turn skill snapshot exceeds its file limit');
    }
    if ((await fs.realpath(source)) !== source) {
      throw new Error(
        'Turn skill snapshots cannot follow links inside a skill',
      );
    }
    const info = await fs.lstat(source);
    sourceStamps.set(source, fileStamp(info));
    if (info.isDirectory()) {
      await fs.mkdir(target, { mode: 0o700 });
      const children = await fs.opendir(source);
      let empty = true;
      for await (const child of children) {
        empty = false;
        await copyTree(
          path.join(source, child.name),
          path.join(target, child.name),
          root,
          files,
          depth + 1,
        );
      }
      if (empty) {
        // The absence of any file cannot identify an empty companion directory.
        files.set(
          path.relative(root, source).split(path.sep).join('/') + '/',
          '',
        );
      }
      return;
    }
    if (!info.isFile()) {
      throw new Error(
        'Turn skill snapshots require regular files and directories',
      );
    }
    if (info.size > MAX_BYTES - bytes) {
      throw new Error('Turn skill snapshot exceeds its byte limit');
    }
    const handle = await fs.open(
      source,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    try {
      if (!isDeepStrictEqual(fileStamp(await handle.stat()), fileStamp(info))) {
        throw new Error(
          'Skill files changed while preparing the turn snapshot',
        );
      }
      // A bounded read also covers a file growing after its initial stat.
      const data = Buffer.alloc(info.size + 1);
      let offset = 0;
      while (offset < data.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await handle.read(data, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== info.size) {
        throw new Error(
          'Skill files changed while preparing the turn snapshot',
        );
      }
      const contents = data.subarray(0, offset);
      bytes += offset;
      files.set(
        path.relative(root, source).split(path.sep).join('/'),
        createHash('sha256')
          .update(contents)
          .update(String(info.mode & 0o100))
          .digest('hex'),
      );
      await fs.writeFile(target, contents, {
        mode: 0o400 | (info.mode & 0o100),
        flag: 'wx',
      });
    } finally {
      await handle.close();
    }
  }

  try {
    const captured: TurnSkillConfig[] = [];
    const resourceDigests = [];
    for (const original of selected) {
      signal?.throwIfAborted();
      const originalDirectory = path.dirname(original.filePath);
      const sharedPackage = await tryAcquirePackageLease(
        original,
        originalDirectory,
      );
      let target: string;
      let files: Map<string, string>;
      let sharedPackageMeta:
        | { relSkillPosix: string; packageDigest: string }
        | undefined;
      if (sharedPackage) {
        const { lease, relSkillDir } = sharedPackage;
        const relSkillPosix = relSkillDir.split(path.sep).join('/');
        target = path.join(
          lease.pkg.targetRoot,
          ...relSkillDir.split(path.sep),
        );
        files = new Map<string, string>();
        const prefix = `${relSkillPosix}/`;
        for (const [relFile, hash] of lease.pkg.files) {
          if (relFile.startsWith(prefix)) {
            files.set(relFile.slice(prefix.length), hash);
          }
        }
        sharedPackageMeta = {
          relSkillPosix,
          packageDigest: lease.pkg.packageDigest,
        };
        let enabledDirs = packageEnabledSkillDirs.get(lease.pkg.targetRoot);
        if (!enabledDirs) {
          enabledDirs = new Set();
          packageEnabledSkillDirs.set(lease.pkg.targetRoot, enabledDirs);
        }
        enabledDirs.add(target);
      } else {
        const parent = await fs.realpath(path.dirname(originalDirectory));
        const source = path.join(parent, path.basename(originalDirectory));
        target = path.join(directory, String(captured.length));
        files = new Map<string, string>();
        await copyTree(source, target, source, files, 0);
      }

      const filePath = path.join(target, path.basename(original.filePath));
      const contents = await fs.readFile(filePath, 'utf8');
      let parsed: SkillConfig;
      if (original.extensionSkillFormat === 'agent-plugins-v1') {
        parsed = parseAgentPluginSkill(
          contents,
          filePath,
          path.basename(originalDirectory),
        );
      } else if (original.level === 'extension') {
        parsed = parseSkillContent(contents, filePath);
      } else if (options?.skillManager) {
        parsed = options.skillManager.parseSkillContent(
          contents,
          original.filePath,
          original.level,
        );
      } else {
        throw new Error('Managed skill snapshot requires its discovery parser');
      }
      if (
        parsed.name !== (original.authoredName ?? original.name) ||
        !isDeepStrictEqual(skillMetadata(parsed), skillMetadata(original))
      ) {
        throw new Error(
          'Skill discovery changed while preparing the turn snapshot',
        );
      }
      resourceDigests.push(
        JSON.stringify([
          original.name,
          original.level,
          original.extensionName,
          original.authoredName,
          ...(sharedPackageMeta
            ? [sharedPackageMeta.relSkillPosix, sharedPackageMeta.packageDigest]
            : []),
          [...files].sort(([first], [second]) =>
            first < second ? -1 : first > second ? 1 : 0,
          ),
        ]),
      );
      captured.push({
        ...original,
        sourceFilePath: original.filePath,
        filePath,
        skillRoot: target,
      });
    }
    for (const [source, expected] of sourceStamps) {
      signal?.throwIfAborted();
      if (!isDeepStrictEqual(fileStamp(await fs.lstat(source)), expected)) {
        throw new Error(
          'Skill files changed while preparing the turn snapshot',
        );
      }
    }
    const digest = createHash('sha256')
      .update(JSON.stringify(resourceDigests.sort()))
      .digest('hex');
    if (
      options?.expectedDigest !== undefined &&
      options.expectedDigest !== digest
    ) {
      throw new Error(
        'The active skill revision differs from the expected digest',
      );
    }
    const snapshot: TurnSkillSnapshot = {
      version: 1,
      id: path.basename(directory),
      digest,
      skills: captured,
    };
    const aliases: PackagePermissionAlias[] = [];
    for (const lease of acquiredPackages.values()) {
      if (!lease) continue;
      const enabledDirs =
        packageEnabledSkillDirs.get(lease.pkg.targetRoot) ?? new Set<string>();
      const disabledSkillDirs = new Set<string>();
      for (const candidate of lease.pkg.disabledCandidateSkillDirs) {
        if (!enabledDirs.has(candidate)) {
          disabledSkillDirs.add(candidate);
        }
      }
      aliases.push({
        targetRoot: lease.pkg.targetRoot,
        sourceRoot: lease.pkg.sourceRoot,
        disabledSkillDirs,
      });
    }
    if (aliases.length > 0) {
      packageAliases.set(snapshot, aliases);
    }
    return {
      snapshot,
      dispose: async () => {
        try {
          await fs.rm(directory, { recursive: true, force: true });
        } finally {
          await releaseAcquiredPackages();
        }
      },
    };
  } catch (error) {
    try {
      await fs.rm(directory, { recursive: true, force: true });
    } finally {
      await releaseAcquiredPackages().catch(() => {});
    }
    throw error;
  }
}
