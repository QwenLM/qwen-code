#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SAFE_SEGMENT_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const SAFE_TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const DOCKER_HUB_LIBRARY_PREFIX = 'docker.io/library/';

export const DEFAULT_MANIFEST_PATH = '.github/ci-base-images.json';
export const INSPECT_TIMEOUT_MS = 60_000;
export const COPY_TIMEOUT_MS = 300_000;

export function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('Manifest must be a JSON object');
  }
  const { registryOwner, mirrorPrefix, images } = manifest;
  if (
    typeof registryOwner !== 'string' ||
    !SAFE_SEGMENT_RE.test(registryOwner)
  ) {
    throw new Error(`Invalid registryOwner: ${String(registryOwner)}`);
  }
  if (typeof mirrorPrefix !== 'string' || !SAFE_SEGMENT_RE.test(mirrorPrefix)) {
    throw new Error(`Invalid mirrorPrefix: ${String(mirrorPrefix)}`);
  }
  if (!Array.isArray(images) || images.length === 0) {
    throw new Error('Manifest images must be a non-empty array');
  }

  const seenIds = new Set();
  const seenTargets = new Set();

  for (const entry of images) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Each manifest entry must be an object');
    }
    const {
      id,
      upstream,
      upstreamTag,
      mirrorRepo,
      mirrorTag,
      digest,
      consumers,
    } = entry;
    if (typeof id !== 'string' || !SAFE_TAG_RE.test(id)) {
      throw new Error(`Invalid image id: ${String(id)}`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate image id: ${id}`);
    }
    seenIds.add(id);

    if (
      typeof upstream !== 'string' ||
      !upstream.startsWith(DOCKER_HUB_LIBRARY_PREFIX)
    ) {
      throw new Error(
        `Image ${id} upstream must start with ${DOCKER_HUB_LIBRARY_PREFIX}: ${String(upstream)}`,
      );
    }
    const libName = upstream.slice(DOCKER_HUB_LIBRARY_PREFIX.length);
    if (!SAFE_SEGMENT_RE.test(libName)) {
      throw new Error(`Invalid Docker Hub library name for ${id}: ${libName}`);
    }
    if (typeof upstreamTag !== 'string' || !SAFE_TAG_RE.test(upstreamTag)) {
      throw new Error(`Invalid upstreamTag for ${id}: ${String(upstreamTag)}`);
    }
    if (typeof mirrorRepo !== 'string' || !SAFE_SEGMENT_RE.test(mirrorRepo)) {
      throw new Error(`Invalid mirrorRepo for ${id}: ${String(mirrorRepo)}`);
    }
    if (typeof mirrorTag !== 'string' || !SAFE_TAG_RE.test(mirrorTag)) {
      throw new Error(`Invalid mirrorTag for ${id}: ${String(mirrorTag)}`);
    }
    if (typeof digest !== 'string' || !DIGEST_RE.test(digest)) {
      throw new Error(`Invalid digest for ${id}: ${String(digest)}`);
    }
    if (
      !Array.isArray(consumers) ||
      consumers.length === 0 ||
      consumers.some((c) => typeof c !== 'string' || c.length === 0)
    ) {
      throw new Error(`Image ${id} must declare at least one consumer path`);
    }

    const targetKey = `${mirrorRepo}:${mirrorTag}`;
    if (seenTargets.has(targetKey)) {
      throw new Error(`Duplicate mirror target ${targetKey}`);
    }
    seenTargets.add(targetKey);
  }

  return manifest;
}

export function loadManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const raw = readFileSync(manifestPath, 'utf8');
  return validateManifest(JSON.parse(raw));
}

export function upstreamCandidates(entry) {
  const libName = entry.upstream.slice(DOCKER_HUB_LIBRARY_PREFIX.length);
  return [
    `mirror.gcr.io/library/${libName}@${entry.digest}`,
    `public.ecr.aws/docker/library/${libName}@${entry.digest}`,
    `${entry.upstream}@${entry.digest}`,
  ];
}

export function targetRefs(manifest, entry) {
  const repo = `ghcr.io/${manifest.registryOwner}/${manifest.mirrorPrefix}/${entry.mirrorRepo}`;
  return {
    repo,
    tagged: `${repo}:${entry.mirrorTag}`,
    digested: `${repo}@${entry.digest}`,
  };
}

export function digestOfRawManifest(buffer) {
  const hash = createHash('sha256').update(buffer).digest('hex');
  return `sha256:${hash}`;
}

function defaultRunSkopeo(args, { timeoutMs }) {
  return spawnSync('skopeo', args, {
    encoding: null,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function inspectRawDigest(ref, runSkopeo) {
  const res = runSkopeo(['inspect', '--raw', `docker://${ref}`], {
    timeoutMs: INSPECT_TIMEOUT_MS,
  });
  if (res.error) {
    throw new Error(`skopeo inspect failed for ${ref}: ${res.error.message}`);
  }
  if (res.status !== 0 || !res.stdout || res.stdout.length === 0) {
    return null;
  }
  return digestOfRawManifest(res.stdout);
}

export function syncImage(
  manifest,
  entry,
  { dryRun = false, runSkopeo = defaultRunSkopeo, log = console.log } = {},
) {
  const target = targetRefs(manifest, entry);
  const sources = upstreamCandidates(entry);

  const existingTagDigest = inspectRawDigest(target.tagged, runSkopeo);
  if (existingTagDigest === entry.digest) {
    log(`up-to-date: ${entry.id} (${target.digested})`);
    return { id: entry.id, status: 'up-to-date', target: target.digested };
  }

  if (dryRun) {
    log(
      `dry-run: would copy ${entry.id} from [${sources.join(', ')}] -> ${target.tagged} (${entry.digest})`,
    );
    return {
      id: entry.id,
      status: 'would-sync',
      target: target.tagged,
      sources,
    };
  }

  const errors = [];
  let copiedFrom = null;

  for (const source of sources) {
    const res = runSkopeo(
      [
        'copy',
        '--all',
        '--preserve-digests',
        '--retry-times',
        '2',
        `docker://${source}`,
        `docker://${target.tagged}`,
      ],
      { timeoutMs: COPY_TIMEOUT_MS },
    );
    if (!res.error && res.status === 0) {
      copiedFrom = source;
      break;
    }
    const stderr = res.stderr ? res.stderr.toString('utf8').trim() : '';
    const detail = res.error
      ? res.error.message
      : stderr || `exit ${res.status}`;
    errors.push(`${source}: ${detail}`);
  }

  if (!copiedFrom) {
    throw new Error(
      `Failed to mirror ${entry.id} (${entry.digest}) to ${target.tagged}:\n${errors.join('\n')}`,
    );
  }

  const verifiedTagDigest = inspectRawDigest(target.tagged, runSkopeo);
  const verifiedCanonDigest = inspectRawDigest(target.digested, runSkopeo);
  if (
    verifiedTagDigest !== entry.digest ||
    verifiedCanonDigest !== entry.digest
  ) {
    throw new Error(
      `Post-copy digest verification failed for ${entry.id}: expected ${entry.digest}, got tag=${verifiedTagDigest} canonical=${verifiedCanonDigest}`,
    );
  }

  log(
    `synced: ${entry.id} from ${copiedFrom} -> ${target.tagged} (${entry.digest})`,
  );
  return {
    id: entry.id,
    status: 'synced',
    source: copiedFrom,
    target: target.digested,
  };
}

export function syncAll(
  manifest,
  {
    imageId = '',
    dryRun = false,
    runSkopeo = defaultRunSkopeo,
    log = console.log,
  } = {},
) {
  validateManifest(manifest);
  const selected = imageId
    ? manifest.images.filter((entry) => entry.id === imageId)
    : manifest.images;

  if (imageId && selected.length === 0) {
    const known = manifest.images.map((e) => e.id).join(', ');
    throw new Error(`Unknown image id "${imageId}". Known ids: ${known}`);
  }

  const results = [];
  for (const entry of selected) {
    results.push(syncImage(manifest, entry, { dryRun, runSkopeo, log }));
  }
  return results;
}

export function parseCliArgs(argv) {
  const opts = {
    manifestPath: DEFAULT_MANIFEST_PATH,
    imageId: '',
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--manifest') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --manifest');
      opts.manifestPath = next;
    } else if (arg === '--image') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value for --image');
      opts.imageId = next;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const manifest = loadManifest(resolve(opts.manifestPath));
  syncAll(manifest, { imageId: opts.imageId, dryRun: opts.dryRun });
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`::error::${message}`);
    process.exit(1);
  }
}
