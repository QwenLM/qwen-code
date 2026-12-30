/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import type { Request } from 'express';
import busboy from 'busboy';
import yauzl from 'yauzl';
import { z } from 'zod';
import { isPortableArtifactPath } from './artifact-path.js';
import { MAX_UPLOAD_BYTES } from '../fs/policy.js';
import {
  bookmarkFeature,
  portableBookmarksSchema,
} from './portable-bookmarks.js';
import {
  bundleLimits,
  sha,
  sessionIdSchema,
  check,
  PortabilityError,
} from './bundle.js';
const {
  maxSessionBundleBytes,
  maxSessionHistoryBytes,
  maxSessionBundleManifestBytes,
  maxSessionBundleArtifacts,
} = bundleLimits;
function limit(ok: boolean) {
  check(ok, 'session_bundle_too_large', 'Session bundle limit exceeded.', 413);
}

export const operationKey = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const MOVE_VERIFICATION_VERSION = 1;
const content = z.object({
  sizeBytes: z.number().int().nonnegative(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
const artifact = z.object({
  artifactId: z.string().min(1).max(256),
  title: z.string(),
  kind: z.string(),
  storage: z.string(),
  status: z.enum([
    'included',
    'excluded',
    'reference',
    'missing',
    'denied',
    'changed',
    'unsupported',
    'too_large',
  ]),
  file: content
    .extend({ entry: z.string(), relativePath: z.string() })
    .optional(),
});
const schema = z
  .object({
    format: z.literal('qwen-session'),
    version: z.literal(1),
    requiredFeatures: z.array(z.literal(bookmarkFeature)).max(1).optional(),
    bookmarks: portableBookmarksSchema.optional(),
    sourceSessionId: sessionIdSchema,
    title: z.string(),
    exportedAt: z.string(),
    transcript: content,
    artifactsIncomplete: z.boolean().optional(),
    artifactMode: z.enum(['complete', 'partial', 'excluded']),
    artifacts: z.array(artifact).max(maxSessionBundleArtifacts),
  })
  .refine((manifest) =>
    manifest.requiredFeatures?.length
      ? !!manifest.bookmarks?.length
      : manifest.bookmarks === undefined,
  );
export async function withStaging<T>(
  directory: string,
  run: (stage: string) => Promise<T>,
) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(path.join(directory, 'stage-'));
  try {
    return await run(stage);
  } finally {
    await rm(stage, { force: true, recursive: true });
  }
}

function safePath(name: string) {
  check(
    isPortableArtifactPath(name),
    'invalid_artifact_path',
    'Invalid or private artifact path.',
  );
  return name;
}

function bounded(max: number) {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, cb) {
      total += chunk.length;
      cb(
        total > max
          ? new PortabilityError(
              413,
              'session_bundle_too_large',
              'Session bundle limit exceeded.',
            )
          : null,
        chunk,
      );
    },
  });
}

export async function receiveImport(req: Request, stage: string) {
  const file = path.join(stage, 'input');
  const digest = createHash('sha256');
  const parser = busboy({
    headers: req.headers,
    limits: {
      files: 1,
      fields: 1,
      parts: 3,
      fieldSize: 8192,
      fileSize: maxSessionBundleBytes + 1,
    },
  });
  let filename: string | undefined;
  let options: string | undefined;
  let failed: unknown;
  let written: Promise<void> | undefined;
  for (const ev of ['fieldsLimit', 'filesLimit', 'partsLimit'] as const)
    parser.on(ev, () => {
      failed = new PortabilityError(
        422,
        'invalid_session_bundle',
        'Expected one file and one options field.',
      );
    });
  parser.on('field', (name, value, info) => {
    if (name === 'options' && !info.valueTruncated) options = value;
  });
  parser.on('file', (name, stream, info) => {
    if (name !== 'file' || !info.filename) {
      stream.resume();
      return;
    }
    filename = info.filename;
    stream.on('data', (chunk: Buffer) => digest.update(chunk));
    written = pipeline(
      stream,
      createWriteStream(file, { flags: 'wx', mode: 0o600 }),
    ).catch((err: unknown) => {
      failed ??= err;
      parser.destroy();
    });
  });
  try {
    await pipeline(req, bounded(maxSessionBundleBytes + 64 * 1024), parser);
  } catch (err) {
    // Destroying the parser after a write failure also reports a truncated form.
    failed ??= err;
  }
  await written;
  if (failed) throw failed;
  check(filename && options);
  limit((await stat(file)).size <= maxSessionBundleBytes);
  return {
    file,
    filename,
    options: JSON.parse(options) as unknown,
    digest: digest.digest('hex'),
  };
}

function openZip(file: string) {
  return new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(
      file,
      { lazyEntries: true, strictFileNames: true, autoClose: false },
      (err, zip) => (err ? reject(err) : resolve(zip!)),
    ),
  );
}

async function entries(zip: yauzl.ZipFile) {
  limit(zip.entryCount <= maxSessionBundleArtifacts + 2);
  const result = new Map<string, yauzl.Entry>();
  let expanded = 0;
  await new Promise<void>((resolve, reject) => {
    zip.on('error', reject);
    zip.once('end', resolve);
    zip.on('entry', (entry: yauzl.Entry) => {
      try {
        const type = (entry.externalFileAttributes >>> 16) & 0o170000;
        check(
          (type === 0 || type === 0o100000) &&
            !entry.isEncrypted() &&
            [0, 8].includes(entry.compressionMethod),
        );
        check(!result.has(entry.fileName));
        if (!result.size)
          check(
            entry.fileName === 'manifest.json' && entry.compressionMethod === 0,
          );
        const max =
          entry.fileName === 'manifest.json'
            ? maxSessionBundleManifestBytes
            : entry.fileName === 'session.jsonl'
              ? maxSessionHistoryBytes
              : MAX_UPLOAD_BYTES;
        expanded += entry.uncompressedSize;
        limit(
          entry.uncompressedSize <= max && expanded <= maxSessionBundleBytes,
        );
        result.set(entry.fileName, entry);
        zip.readEntry();
      } catch (err) {
        reject(err);
      }
    });
    zip.readEntry();
  });
  return result;
}

function readEntry(zip: yauzl.ZipFile, entry: yauzl.Entry) {
  return new Promise<Buffer>((resolve, reject) =>
    zip.openReadStream(entry, (error, input) => {
      if (error || !input) {
        reject(error);
        return;
      }
      resolve(buffer(input));
    }),
  );
}

export async function readBundle(
  file: string,
  filename: string,
  stage?: string,
) {
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const files = new Map<string, string>();
  if (filename.toLowerCase().endsWith('.jsonl')) {
    const sourceSessionId = sessionIdSchema.parse(filename.slice(0, -6));
    limit((await stat(file)).size <= maxSessionHistoryBytes);
    return {
      sourceSessionId,
      history: utf8.decode(await readFile(file)),
      manifest: undefined,
      files,
    };
  }
  const zip = await openZip(file);
  try {
    const table = await entries(zip);
    const load = async (name: string, expected?: z.infer<typeof content>) => {
      const entry = table.get(name);
      check(entry);
      if (expected) check(entry.uncompressedSize === expected.sizeBytes);
      const data = await readEntry(zip, entry);
      check(
        data.length === entry.uncompressedSize &&
          crc32(data) === entry.crc32 &&
          (!expected || sha(data) === expected.digest),
      );
      return data;
    };
    const manifest = schema.parse(
      JSON.parse(utf8.decode(await load('manifest.json'))),
    );
    const history = utf8.decode(
      await load('session.jsonl', manifest.transcript),
    );
    const claims = new Map<string, string>();
    const ids = new Set<string>();
    for (const item of manifest.artifacts) {
      check(!ids.has(item.artifactId));
      ids.add(item.artifactId);
      check((item.status === 'included') === (item.file !== undefined));
      if (manifest.artifactMode === 'complete')
        check(item.status === 'included' || item.status === 'reference');
      if (!item.file) continue;
      const { entry, relativePath, digest } = item.file;
      check(manifest.artifactMode !== 'excluded' && table.has(entry));
      safePath(relativePath);
      check(
        entry ===
          (item.storage === 'workspace'
            ? 'artifacts/workspace/' + relativePath
            : 'artifacts/local/' +
              safePath(item.artifactId) +
              '/' +
              relativePath),
      );
      check(!claims.has(entry) || (!stage && claims.get(entry) === digest));
      claims.set(entry, digest);
      check(table.get(entry)?.uncompressedSize === item.file.sizeBytes);
    }
    check(table.size === claims.size + 2);
    if (stage) {
      for (const { file } of manifest.artifacts) {
        if (!file) continue;
        // Validate every selected entry before publishing any file. Never
        // use an archive name to choose a location in the staging directory.
        const output = path.join(stage, 'asset-' + files.size);
        await writeFile(output, await load(file.entry, file), {
          flag: 'wx',
          mode: 0o600,
        });
        files.set(file.entry, output);
      }
    }
    return {
      sourceSessionId: manifest.sourceSessionId,
      history,
      manifest,
      files,
    };
  } finally {
    zip.close();
  }
}

export async function fileDigest(file: string) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
