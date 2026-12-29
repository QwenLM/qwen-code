/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { openNoFollow } from '../utils/no-follow-open.js';
import { MOD_MAX_SOURCE_BYTES, type ModDefinition } from './types.js';
import { parseModDependencies } from './dependencies.js';

function isContainedFile(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    Boolean(relative) &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
}

export async function readModFile(
  root: string,
  file: string,
  maxBytes = MOD_MAX_SOURCE_BYTES,
): Promise<{ entry: string; source: string }> {
  if (!isContainedFile(root, file)) {
    throw new Error('Mod file must stay inside the installed extension.');
  }
  let current = root;
  for (const part of path.relative(root, file).split(path.sep)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) {
      throw new Error('Mod files cannot be symbolic links.');
    }
    if (current === file && !stat.isFile()) {
      throw Object.assign(new Error('Mod input must be a regular file.'), {
        code: stat.isDirectory() ? 'EISDIR' : undefined,
      });
    }
  }
  const entry = await fs.realpath(file);
  if (!isContainedFile(root, entry)) {
    throw new Error('Mod file must stay inside the installed extension.');
  }
  const handle = await openNoFollow(entry);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) {
      throw new Error(
        `Mod file exceeds the ${maxBytes / (1024 * 1024)} MiB regular-file limit.`,
      );
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size)
      throw new Error('Mod file changed while it was read.');
    return { entry, source: buffer.subarray(0, offset).toString('utf8') };
  } finally {
    await handle.close();
  }
}

export async function readModJson(
  root: string,
  relative: string,
  maxBytes?: number,
): Promise<unknown> {
  try {
    if (path.isAbsolute(relative)) {
      throw new Error('Mod manifest path must be relative to the extension.');
    }
    const { source } = await readModFile(
      root,
      path.resolve(root, relative),
      maxBytes,
    );
    return JSON.parse(source.replace(/^\uFEFF/, '')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function readManifest(
  root: string,
  relative: string,
): Promise<Record<string, unknown> | undefined> {
  const value = await readModJson(root, relative);
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Mod manifest must be a JSON object.');
  }
  return value as Record<string, unknown>;
}

export async function loadModSource(
  extensionPath: string,
  legacyManifest = '.claude-plugin/plugin.json',
): Promise<ModDefinition | undefined> {
  const root = await fs.realpath(extensionPath);
  const qwen = await readManifest(root, 'qwen-extension.json');
  // External Qwen hook manifests belong to the existing classic hook loader.
  if (
    typeof qwen?.['hooks'] === 'string' &&
    (path.isAbsolute(qwen['hooks']) ||
      !isContainedFile(root, path.resolve(root, qwen['hooks'])))
  ) {
    return undefined;
  }
  // Conversion preserves the effective Claude manifest and its relative paths.
  const claude = await readManifest(root, legacyManifest);
  const hooksPath =
    typeof qwen?.['hooks'] === 'string'
      ? qwen['hooks']
      : typeof claude?.['hooks'] === 'string'
        ? claude['hooks']
        : 'hooks/hooks.json';
  // Claude conversion ignores these paths; discovery must not revive them.
  if (
    path.isAbsolute(hooksPath) ||
    !isContainedFile(root, path.resolve(root, hooksPath))
  ) {
    return undefined;
  }
  const hooks = await readManifest(root, hooksPath);
  if (!hooks || !Object.hasOwn(hooks, 'modules')) return undefined;
  const modules = hooks['modules'];
  if (
    !Array.isArray(modules) ||
    modules.length !== 1 ||
    typeof modules[0] !== 'string' ||
    path.isAbsolute(modules[0]) ||
    !/\.(?:[cm]?js|[cm]?ts|[jt]sx)$/.test(modules[0])
  ) {
    throw new Error(
      'Mods require one relative JavaScript, TypeScript or JSX module.',
    );
  }
  const manifest = { ...claude, ...qwen };
  const entry = path.resolve(root, path.dirname(hooksPath), modules[0]);
  return {
    root,
    ...(await readModFile(root, entry)),
    userConfig: manifest['userConfig'],
    dependencies: parseModDependencies(manifest['dependencies']),
  };
}

export async function loadModDependencies(extensionPath: string) {
  const root = await fs.realpath(extensionPath);
  const qwen = await readManifest(root, 'qwen-extension.json');
  const claude = await readManifest(root, '.claude-plugin/plugin.json');
  return parseModDependencies({ ...claude, ...qwen }['dependencies']);
}
