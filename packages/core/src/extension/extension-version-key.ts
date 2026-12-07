/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { ExtensionInstallMetadata } from '../config/config.js';
import type { ExtensionConfig } from './extensionManager.js';
import { EXTENSION_SETTINGS_FILENAME } from './variables.js';
import { EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME } from './extension-git-credentials.js';

const IGNORED_CONTENT_HASH_FILES = new Set([
  '.qwen-extension-install.json',
  '.qwen-extension-settings.json',
  EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME,
  EXTENSION_SETTINGS_FILENAME,
  '.DS_Store',
]);

export function includeVersionedArtifactPath(relativePath: string): boolean {
  return (
    !IGNORED_CONTENT_HASH_FILES.has(relativePath) &&
    !relativePath.split(path.sep).includes('.git')
  );
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolved;
    throw error;
  }
}

/**
 * Computes a deterministic SHA-256 content digest over all regular files in
 * `rootDir`, ignoring managed install/settings sidecars so identical archives
 * or local copies hash to the same digest across machines.
 */
export async function computeDirectoryContentHash(
  rootDir: string,
  skipSymlinks = false,
): Promise<string> {
  const hash = crypto.createHash('sha256');
  const ancestors = new Set<string>();
  const walk = async (currentDir: string, relPrefix: string): Promise<void> => {
    const realDir = await fsp.realpath(currentDir);
    if (ancestors.has(realDir)) {
      throw new Error(`Circular symlink in extension source: ${relPrefix}`);
    }
    ancestors.add(realDir);
    const entries = await fsp.readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (!includeVersionedArtifactPath(path.relative(rootDir, fullPath))) {
        continue;
      }
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (skipSymlinks && entry.isSymbolicLink()) continue;
      // copyExtension skips any entry it cannot stat, so the hash skips the
      // same entries: an unresolvable link must not fail the install alone.
      const stats = entry.isSymbolicLink()
        ? await fsp.stat(fullPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT' || error.code === 'ELOOP') {
              return undefined;
            }
            throw error;
          })
        : entry;
      if (stats?.isDirectory()) {
        hash.update(`dir:${relPath}\0`);
        await walk(fullPath, relPath);
      } else if (stats?.isFile()) {
        const mode = (await fsp.stat(fullPath)).mode & 0o111;
        const content = await fsp.readFile(fullPath);
        hash.update(`file:${relPath}\0${mode}\0${content.byteLength}\0`);
        hash.update(content);
        hash.update('\0');
      }
    }
    ancestors.delete(realDir);
  };
  await walk(rootDir, '');
  return hash.digest('hex');
}

/**
 * Computes a deterministic version locator key for a resolved install source.
 * Returns `undefined` for credentialed installs (`snapshot` / `stored`) so
 * private credentials are never silently shared across workspaces.
 */
export function computeVersionKey(
  config: Pick<ExtensionConfig, 'name' | 'version'>,
  installMetadata: ExtensionInstallMetadata,
  contentHash?: string,
): string | undefined {
  if (
    installMetadata.type === 'snapshot' ||
    installMetadata.credentialPersistence === 'stored'
  ) {
    return undefined;
  }
  const normalizedName = config.name.toLowerCase();
  const pluginSuffix = installMetadata.pluginName
    ? `:plugin:${installMetadata.pluginName}`
    : '';
  if (
    installMetadata.externalContent &&
    (installMetadata.type === 'git' ||
      installMetadata.type === 'github-release' ||
      installMetadata.type === 'npm')
  ) {
    return contentHash
      ? `${installMetadata.type}-content:${installMetadata.source.toLowerCase()}:${contentHash}${pluginSuffix}`
      : undefined;
  }
  switch (installMetadata.type) {
    case 'npm': {
      const registry = (installMetadata.registryUrl ?? 'default').replace(
        /\/+$/,
        '',
      );
      const version = installMetadata.releaseTag ?? config.version;
      return `npm:${registry}:${normalizedName}@${version}${pluginSuffix}`;
    }
    case 'github-release': {
      const tag = installMetadata.releaseTag ?? config.version;
      return `gh-release:${installMetadata.source.toLowerCase()}:${tag}${pluginSuffix}`;
    }
    case 'git': {
      const rev =
        installMetadata.gitCommit ?? installMetadata.ref ?? config.version;
      return `git:${installMetadata.source.toLowerCase()}:${rev}${pluginSuffix}`;
    }
    case 'link': {
      const target = canonicalizePath(installMetadata.source);
      const normalizedTarget =
        process.platform === 'win32' || process.platform === 'darwin'
          ? target.toLowerCase()
          : target;
      return `link:${normalizedTarget}`;
    }
    case 'local':
    case 'archive-url': {
      const digest = contentHash ?? config.version;
      return `content:${normalizedName}:${digest}${pluginSuffix}`;
    }
    default:
      return undefined;
  }
}

export function getVersionedExtensionId(
  baseId: string,
  versionKey: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`v2:${baseId}:${versionKey}`)
    .digest('hex');
}

export function sanitizeVersionSlotSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9-_.]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'v';
  }
  return cleaned;
}

/**
 * Produces a readable, store-valid directory slot name under
 * `<QWEN_HOME>/extension-versions/<name>/<slot>/`.
 *
 * Uses `<version>` directly when unambiguous, falling back to
 * `<label>-<id8>` when linking, when no semver tag exists, or when another
 * installed version of the same extension already claims that slot name.
 */
export function formatVersionSlot(
  config: Pick<ExtensionConfig, 'version'>,
  installMetadata: ExtensionInstallMetadata,
  extensionId: string,
  occupiedSlotsByOtherIds: ReadonlySet<string> = new Set(),
): string {
  const shortId = extensionId.slice(0, 8);
  let baseLabel: string;
  if (installMetadata.type === 'link') {
    const dirBase = path.basename(canonicalizePath(installMetadata.source));
    baseLabel = `link-${sanitizeVersionSlotSegment(dirBase)}`;
  } else if (installMetadata.type === 'git' && installMetadata.gitCommit) {
    const ver = sanitizeVersionSlotSegment(config.version || 'git');
    baseLabel = `${ver}-${installMetadata.gitCommit.slice(0, 7)}`;
  } else {
    baseLabel = sanitizeVersionSlotSegment(
      installMetadata.releaseTag ?? config.version ?? 'v',
    );
  }

  const suffixedByDefault =
    installMetadata.type === 'link' ||
    installMetadata.type === 'local' ||
    installMetadata.type === 'archive-url' ||
    installMetadata.type === 'snapshot';

  const candidate = suffixedByDefault ? `${baseLabel}-${shortId}` : baseLabel;
  if (!occupiedSlotsByOtherIds.has(candidate.toLowerCase())) {
    return candidate;
  }
  const shortFallback = `${baseLabel}-${shortId}`;
  if (
    shortFallback.toLowerCase() !== candidate.toLowerCase() &&
    !occupiedSlotsByOtherIds.has(shortFallback.toLowerCase())
  ) {
    return shortFallback;
  }
  // The full identity id is unique per install source, so this last-resort
  // fallback cannot collide with another identity of the same name.
  return `${baseLabel}-${extensionId}`;
}
