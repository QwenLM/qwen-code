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
import type { SkillConfig } from './types.js';

const MAX_ENTRIES = 4096;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_DEPTH = 32;

class UnsupportedSnapshotTree extends Error {}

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
  roots: Map<string, string>;
}

// Scope permission aliases to the exact snapshot that staged each library.
const librarySources = new WeakMap<TurnSkillSnapshot, Map<string, string>>();

const activeView = new AsyncLocalStorage<SnapshotView>();

export function runWithTurnSkillSnapshot<T>(
  snapshot: TurnSkillSnapshot,
  task: () => T,
): T {
  const roots = new Map(librarySources.get(snapshot));
  for (const skill of snapshot.skills) {
    roots.set(path.dirname(skill.filePath), path.dirname(skill.sourceFilePath));
  }
  return activeView.run({ snapshot, roots, activations: new Map() }, task);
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

/** Treat a staged copy as an alias of its source in file permission rules. */
export function getTurnSkillSourcePath(filePath: string): string | undefined {
  const view = activeView.getStore();
  if (!view) return undefined;
  for (const [target, source] of view.roots) {
    const relative = path.relative(target, filePath);
    if (
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      // Staging creates regular files under a canonical root. If the actual
      // destination changed, evaluate it under the usual file policy instead
      // of transferring the original Skill's access to a different file.
      if (realpathNearestExisting(filePath) !== filePath) return undefined;
      return path.join(source, relative);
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

  async function copyTree(
    source: string,
    target: string,
    root: string,
    files: Map<string, string>,
    depth: number,
    stamps = sourceStamps,
  ) {
    signal?.throwIfAborted();
    if (++entries > MAX_ENTRIES || depth > MAX_DEPTH) {
      throw new UnsupportedSnapshotTree(
        'Turn skill snapshot exceeds its file limit',
      );
    }
    const info = await fs.lstat(source);
    if (info.isSymbolicLink() || (await fs.realpath(source)) !== source) {
      throw new UnsupportedSnapshotTree(
        'Turn skill snapshots cannot follow links inside a skill',
      );
    }
    stamps.set(source, fileStamp(info));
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
          stamps,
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
      throw new UnsupportedSnapshotTree(
        'Turn skill snapshots require regular files and directories',
      );
    }
    if (info.size > MAX_BYTES - bytes) {
      throw new UnsupportedSnapshotTree(
        'Turn skill snapshot exceeds its byte limit',
      );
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

  const libraries = new Map<string, { target: string; digest: string }>();
  const skipped = new Set<string>();
  const aliases = new Map<string, string>();

  // Only native extensions with the standard <root>/skills/<skill> layout
  // share a sibling directory. Key by physical root, never by logical extension name.
  async function stageLibrary(
    root: string,
    parent: string,
    requiredDirectory?: string,
  ) {
    if (parent !== path.join(root, 'skills')) {
      throw new Error('Skill directory does not belong to its extension');
    }
    const name = requiredDirectory ?? 'lib';
    if (
      !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(name) ||
      name.endsWith('.') ||
      name.toLowerCase() === 'skills'
    ) {
      throw new Error(
        'snapshotSkillLib must name a single sibling directory of skills',
      );
    }
    if (libraries.has(root) || skipped.has(root)) return;
    const lib = path.join(root, name);
    const target = path.join(directory, 'extension-' + libraries.size);
    const staged = path.join(target, name);
    const files = new Map<string, string>();
    const stamps = new Map<string, FileStamp>();
    const initialBytes = bytes;
    const initialEntries = entries;
    let created = false;
    try {
      if (!(await fs.lstat(lib)).isDirectory()) {
        throw new UnsupportedSnapshotTree(
          'Expected a regular extension library directory',
        );
      }
      await fs.mkdir(path.join(target, 'skills'), {
        recursive: true,
        mode: 0o700,
      });
      created = true;
      await copyTree(lib, staged, lib, files, 0, stamps);
    } catch (error) {
      signal?.throwIfAborted();
      if (
        requiredDirectory !== undefined ||
        !(
          error instanceof UnsupportedSnapshotTree ||
          ['ENOENT', 'ELOOP', 'EACCES', 'EPERM'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          )
        )
      )
        throw error;
      if (created) await fs.rm(target, { recursive: true, force: true });
      bytes = initialBytes;
      entries = initialEntries;
      skipped.add(root);
      return;
    }
    for (const [file, stamp] of stamps) sourceStamps.set(file, stamp);
    const digest = createHash('sha256')
      .update(JSON.stringify(name))
      .update(
        JSON.stringify(
          [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ),
      )
      .digest('hex');
    const entry = { target, digest };
    libraries.set(root, entry);
    aliases.set(staged, lib);
  }

  try {
    const captured: TurnSkillConfig[] = [];
    // Reserve space for every Skill before optional libraries consume the budget.
    const stagedSkills = [];
    for (const original of selected) {
      signal?.throwIfAborted();
      const originalDirectory = path.dirname(original.filePath);
      const parent = await fs.realpath(path.dirname(originalDirectory));
      const source = path.join(parent, path.basename(originalDirectory));
      const target = path.join(directory, String(stagedSkills.length));
      const files = new Map<string, string>();
      await copyTree(source, target, source, files, 0);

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
      const libraryRoot =
        original.level === 'extension' && !original.extensionSkillFormat
          ? original.sharedLibraryRoot
          : undefined;
      stagedSkills.push({
        original,
        parent,
        source,
        target,
        files,
        libraryRoot,
      });
    }
    // Allocate scarce space independently of discovery order, without
    // changing the caller's Skill order or override priority.
    const candidates = stagedSkills.filter(
      ({ libraryRoot }) => libraryRoot !== undefined,
    );
    candidates.sort(({ original: a }, { original: b }) => {
      if (!!a.requiredLibraryDirectory !== !!b.requiredLibraryDirectory)
        return a.requiredLibraryDirectory ? -1 : 1;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (const { original, parent, libraryRoot } of candidates) {
      if (libraryRoot)
        await stageLibrary(
          libraryRoot,
          parent,
          original.requiredLibraryDirectory,
        );
    }
    const resourceDigests = [];
    for (const item of stagedSkills) {
      const { original, source, files } = item;
      const library = item.libraryRoot
        ? libraries.get(item.libraryRoot)
        : undefined;
      const target = library
        ? path.join(library.target, 'skills', path.basename(source))
        : item.target;
      if (library) await fs.rename(item.target, target);
      const filePath = path.join(target, path.basename(original.filePath));
      resourceDigests.push(
        JSON.stringify([
          original.name,
          original.level,
          original.extensionName,
          original.authoredName,
          ...(library ? [path.basename(source), library.digest] : []),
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
    if (aliases.size) librarySources.set(snapshot, aliases);
    return {
      snapshot,
      dispose: () => fs.rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}
