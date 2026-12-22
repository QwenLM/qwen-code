/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import semver from 'semver';

export const AOT_PREVIEW_TAG_PREFIX = 'bun-aot-preview-v';
export const AOT_PREVIEW_RELEASES_API_URL =
  'https://api.github.com/repos/QwenLM/qwen-code/releases?per_page=100';
export const AOT_PREVIEW_TARGETS = new Set(['linux-x64', 'darwin-arm64']);

const CONCRETE_VERSION_RE = /^\d+\.\d+\.\d+(-[\w.]+)?$/;
const RESERVED_REVISION_SUFFIX_RE = /-r\d*$/;
const POSITIVE_REVISION_SUFFIX_RE = /-r([1-9]\d*)$/;
const GITHUB_REPOSITORIES_RELEASES_PATH_RE = /^\/repositories\/\d+\/releases$/;

export interface ParsedAotPreviewTag {
  tag: string;
  version: string;
  revision: number;
}

/**
 * Parses an isolated Bun AOT preview release tag matching the contract shared
 * with `.github/workflows/bun-aot-preview-release.yml` and
 * `scripts/installation/install-bun-aot-preview.sh`:
 * `bun-aot-preview-v<version>` or `bun-aot-preview-v<version>-r<positive-int>`,
 * where `<version>` never ends in `-r<digits>`.
 */
export function parseAotPreviewTag(raw: string): ParsedAotPreviewTag | null {
  if (!raw.startsWith(AOT_PREVIEW_TAG_PREFIX)) {
    return null;
  }
  const rest = raw.slice(AOT_PREVIEW_TAG_PREFIX.length);
  let version = rest;
  let revision = 0;

  const revMatch = POSITIVE_REVISION_SUFFIX_RE.exec(rest);
  if (revMatch) {
    const parsedRevision = Number(revMatch[1]);
    if (!Number.isSafeInteger(parsedRevision) || parsedRevision < 1) {
      return null;
    }
    revision = parsedRevision;
    version = rest.slice(0, -revMatch[0].length);
  }

  if (
    RESERVED_REVISION_SUFFIX_RE.test(version) ||
    !CONCRETE_VERSION_RE.test(version) ||
    semver.valid(version) === null
  ) {
    return null;
  }

  return { tag: raw, version, revision };
}

export function formatAotPreviewTag(version: string): string {
  const bare = version.startsWith('v') ? version.slice(1) : version;
  if (
    RESERVED_REVISION_SUFFIX_RE.test(bare) ||
    !CONCRETE_VERSION_RE.test(bare) ||
    semver.valid(bare) === null
  ) {
    throw new Error(`Invalid Bun AOT preview version: ${version}`);
  }
  return `${AOT_PREVIEW_TAG_PREFIX}${bare}`;
}

export function aotPreviewArchiveName(target: string): string {
  if (!AOT_PREVIEW_TARGETS.has(target)) {
    throw new Error(`Unsupported Bun AOT preview target: ${target}`);
  }
  return `qwen-code-${target}-bun-aot-preview.tar.gz`;
}

export function compareAotPreviewTags(
  a: ParsedAotPreviewTag,
  b: ParsedAotPreviewTag,
): number {
  const cmp = semver.compare(a.version, b.version);
  return cmp !== 0 ? cmp : a.revision - b.revision;
}

function hasUploadedAsset(assets: unknown[], assetName: string): boolean {
  return assets.some((asset) => {
    if (typeof asset !== 'object' || asset === null || Array.isArray(asset)) {
      return false;
    }
    const name = Reflect.get(asset, 'name');
    const state = Reflect.get(asset, 'state');
    return name === assetName && (state === undefined || state === 'uploaded');
  });
}

export function selectLatestAotPreviewRelease(
  releases: unknown,
  target: string,
): ParsedAotPreviewTag | null {
  if (!Array.isArray(releases)) {
    throw new Error('Invalid GitHub releases response');
  }
  const expectedArchive = aotPreviewArchiveName(target);
  let best: ParsedAotPreviewTag | null = null;

  for (const release of releases) {
    if (
      typeof release !== 'object' ||
      release === null ||
      Array.isArray(release)
    ) {
      continue;
    }
    if (Reflect.get(release, 'draft') === true) {
      continue;
    }
    const tagName = Reflect.get(release, 'tag_name');
    if (typeof tagName !== 'string') {
      continue;
    }
    const parsed = parseAotPreviewTag(tagName);
    if (!parsed) {
      continue;
    }
    const assets = Reflect.get(release, 'assets');
    if (
      !Array.isArray(assets) ||
      !hasUploadedAsset(assets, expectedArchive) ||
      !hasUploadedAsset(assets, 'SHA256SUMS')
    ) {
      continue;
    }
    if (!best || compareAotPreviewTags(parsed, best) > 0) {
      best = parsed;
    }
  }

  return best;
}

export function parseNextReleasesPageUrl(
  linkHeader: string | null,
  expectedOrigin: string,
  expectedPathname: string,
): URL | null {
  if (!linkHeader) {
    return null;
  }
  for (const part of linkHeader.split(',')) {
    const match = /^\s*<([^>]+)>\s*;\s*(.+)$/.exec(part);
    if (!match) continue;
    const params = match[2]!.split(';').map((param) => param.trim());
    if (!params.some((param) => /^rel="?next"?$/i.test(param))) {
      continue;
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(match[1]!);
    } catch {
      return null;
    }
    if (
      nextUrl.protocol !== 'https:' ||
      nextUrl.origin !== expectedOrigin ||
      nextUrl.username ||
      nextUrl.password ||
      (nextUrl.pathname !== expectedPathname &&
        !GITHUB_REPOSITORIES_RELEASES_PATH_RE.test(nextUrl.pathname))
    ) {
      return null;
    }
    return nextUrl;
  }
  return null;
}
