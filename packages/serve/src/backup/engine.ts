/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { z } from 'zod';
import { checkBackupHealth } from './health.js';
import { spaceStats } from './space-stats.js';
import type { BackupStorage } from './storage.js';

const HEADER = 'repository.json';
const MAX_HEADER = 1024;
const MAX_BUFFERED = 256 * 1024 * 1024;
const MAX_STREAM = 1024 ** 4;
const MAX_FILES = 10000;
const BLOCK = 4 * 1024 * 1024;
const MAX_MANIFEST = 8 * 1024 * 1024;
const OVERHEAD = 12 + 16;
const id = z.string().regex(/^[0-9a-f]{32}$/);
const header = z.strictObject({
  version: z.literal(1),
  repositoryId: id,
  wrappedKey: z.string().regex(/^[0-9a-f]{120}$/),
});
const descriptor = z.strictObject({
  path: z.string().min(1).max(4096),
  source: z.string().min(1).max(128),
  size: z.number().int().nonnegative().max(MAX_STREAM),
});
const entry = descriptor.extend({ sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const manifest = z.discriminatedUnion('version', [
  z.strictObject({
    version: z.literal(1),
    createdAt: z.iso.datetime(),
    files: z
      .array(entry.extend({ objectId: id }))
      .min(1)
      .max(MAX_FILES),
  }),
  z.strictObject({
    version: z.literal(2),
    createdAt: z.iso.datetime(),
    files: z.array(entry).min(1).max(MAX_FILES),
  }),
]);
type Manifest = z.infer<typeof manifest>;

export interface BackupFile {
  source: string;
  path: string;
  data: Uint8Array;
}

export interface SnapshotInfo {
  snapshotId: string;
  createdAt: string;
  sources: string[];
  fileCount: number;
}

export interface BackupStreamFile {
  source: string;
  path: string;
  size: number;
  chunks: AsyncIterable<Uint8Array>;
}

function fileValidator(limit: number) {
  const files = new Set<string>();
  const directories = new Set<string>();
  let total = 0;
  let budget = MAX_MANIFEST;
  return ({ path, source, size }: z.infer<typeof descriptor>) => {
    total += size;
    budget -= Buffer.byteLength(JSON.stringify({ path, source, size }));
    if (files.size >= MAX_FILES || total > limit || budget < 0) {
      throw new Error('Backup exceeds snapshot limits');
    }
    let name = '';
    for (const part of path.split('/')) {
      if (
        !part ||
        Buffer.from(part).toString() !== part ||
        Buffer.byteLength(part) > 255 ||
        /[<>:"\\|?*]|[. ]$/.test(part) ||
        Array.from(part).some((c) => c.charCodeAt(0) < 32) ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\.|$)/i.test(part)
      ) {
        throw new Error('Invalid backup path');
      }
      if (name) directories.add(name);
      // Lowercase first so ẞ and ß both expand to SS, then compose dotted I.
      name +=
        '/' +
        part.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC');
      if (files.has(name)) throw new Error('Conflicting backup paths');
    }
    if (directories.has(name)) throw new Error('Conflicting backup paths');
    files.add(name);
  };
}

function validate(value: unknown): Manifest {
  const result = manifest.safeParse(value);
  if (!result.success) throw new Error('Invalid backup manifest');
  const metadata = result.data;
  const check = fileValidator(
    metadata.version === 1 ? MAX_BUFFERED : MAX_STREAM,
  );
  metadata.files.forEach(check);
  if (metadata.version === 1) {
    const ids = new Set(metadata.files.map((file) => file.objectId));
    if (ids.size !== metadata.files.length) throw new Error('Duplicate object');
  }
  return metadata;
}

// V2 encodes both ordinals in the authenticated key, not a growing block list.
function blockId(file: number, block: number) {
  return (
    file.toString(16).padStart(16, '0') + block.toString(16).padStart(16, '0')
  );
}

async function* blocks(chunks: AsyncIterable<Uint8Array>, size: number) {
  let remaining = size;
  let buffer = Buffer.allocUnsafe(Math.min(BLOCK, remaining));
  let used = 0;
  for await (const chunk of chunks) {
    if (!(chunk instanceof Uint8Array) || chunk.length > remaining)
      throw new Error('Invalid backup length');
    const length = chunk.length;
    for (let offset = 0; offset < length; ) {
      const count = Math.min(buffer.length - used, length - offset);
      const slice = chunk.subarray(offset, offset + count);
      if (slice.length !== count) throw new Error('Invalid backup length');
      buffer.set(slice, used);
      offset += count;
      used += count;
      remaining -= count;
      if (used === buffer.length) {
        yield buffer;
        buffer = Buffer.allocUnsafe(Math.min(BLOCK, remaining));
        used = 0;
      }
    }
  }
  if (remaining) throw new Error('Invalid backup length');
  if (!size) yield buffer;
}

function validateRepository(repositoryId: string, recoveryKey: Uint8Array) {
  id.parse(repositoryId);
  if (!(recoveryKey instanceof Uint8Array) || recoveryKey.byteLength !== 32) {
    throw new Error('Expected a 32-byte recovery key');
  }
}

function digest(data: Uint8Array) {
  return createHash('sha256').update(data).digest('hex');
}

function aad(repositoryId: string, key: string) {
  return Buffer.from(`qwen-code/backup/v1/${repositoryId}/${key}`);
}

function seal(secret: Uint8Array, identity: Buffer, data: Uint8Array) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret, nonce);
  cipher.setAAD(identity);
  return Buffer.concat([
    nonce,
    cipher.update(data),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

function unseal(secret: Uint8Array, identity: Buffer, data: Uint8Array) {
  if (data.length < OVERHEAD) throw new Error('Truncated backup');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    secret,
    data.subarray(0, 12),
    {
      authTagLength: 16,
    },
  );
  decipher.setAAD(identity);
  decipher.setAuthTag(data.subarray(-16));
  const plaintext = decipher.update(data.subarray(12, -16));
  decipher.final();
  return plaintext;
}

async function read(storage: BackupStorage, key: string, limit: number) {
  // One extra byte distinguishes an oversized value from a valid prefix.
  const data = await storage.get(key, limit + 1);
  if (data === undefined) throw new Error('Missing backup data');
  return data;
}

async function publish(storage: BackupStorage, key: string, data: Buffer) {
  const expected = digest(data);
  if (!(await storage.putIfAbsent(key, data)))
    throw new Error('Backup conflict');
  if (digest(await read(storage, key, data.length)) !== expected) {
    throw new Error('Backup readback failed');
  }
}

function info(
  snapshotId: string,
  { createdAt, files }: Manifest,
): SnapshotInfo {
  return {
    snapshotId,
    createdAt,
    sources: [...new Set(files.map((file) => file.source))],
    fileCount: files.length,
  };
}

export class BackupService {
  readonly #secret: Buffer;

  private constructor(
    private readonly storage: BackupStorage,
    private readonly repositoryId: string,
    private readonly headerHash: string,
    secret: Buffer,
  ) {
    this.#secret = secret;
  }

  static async initialize(
    storage: BackupStorage,
    repositoryId: string,
    recoveryKey: Uint8Array,
  ): Promise<BackupService> {
    validateRepository(repositoryId, recoveryKey);
    const secret = randomBytes(32);
    const wrappedKey = seal(recoveryKey, aad(repositoryId, HEADER), secret);
    const data = Buffer.from(
      JSON.stringify({
        version: 1,
        repositoryId,
        wrappedKey: wrappedKey.toString('hex'),
      }),
    );
    await publish(storage, HEADER, data);
    return new BackupService(storage, repositoryId, digest(data), secret);
  }

  static async open(
    storage: BackupStorage,
    repositoryId: string,
    recoveryKey: Uint8Array,
  ): Promise<BackupService> {
    validateRepository(repositoryId, recoveryKey);
    const data = await read(storage, HEADER, MAX_HEADER);
    if (data.length > MAX_HEADER) throw new Error('Oversized backup header');
    const parsed = header.safeParse(JSON.parse(Buffer.from(data).toString()));
    if (!parsed.success || parsed.data.repositoryId !== repositoryId) {
      throw new Error('Invalid backup repository');
    }
    const secret = unseal(
      recoveryKey,
      aad(repositoryId, HEADER),
      Buffer.from(parsed.data.wrappedKey, 'hex'),
    );
    return new BackupService(storage, repositoryId, digest(data), secret);
  }

  private async write(key: string, data: Uint8Array, signal?: AbortSignal) {
    const encrypted = seal(this.#secret, aad(this.repositoryId, key), data);
    const header = await read(this.storage, HEADER, MAX_HEADER);
    if (digest(header) !== this.headerHash) {
      throw new Error('Backup repository changed');
    }
    signal?.throwIfAborted();
    await publish(this.storage, key, encrypted);
  }

  async create(files: readonly BackupFile[]): Promise<SnapshotInfo> {
    const check = fileValidator(MAX_BUFFERED);
    const entries = files.map(({ path, source, data }) => {
      const file = descriptor.parse({ path, source, size: data.byteLength });
      check(file);
      return { ...file, sha256: digest(data) };
    });
    async function* stream() {
      for (const [index, { sha256, ...file }] of entries.entries()) {
        const data = files[index].data;
        if (digest(data) !== sha256) throw new Error('Backup source changed');
        yield {
          ...file,
          chunks: (async function* () {
            yield data;
          })(),
        };
      }
    }
    return this.createSnapshot(stream(), entries);
  }

  createStream(
    files: AsyncIterable<BackupStreamFile>,
    options?: {
      protectAgainstLoss?: boolean;
      signal?: AbortSignal;
      includeSessions?: boolean;
    },
  ): Promise<SnapshotInfo> {
    return this.createSnapshot(files, undefined, options);
  }

  private async createSnapshot(
    files: AsyncIterable<BackupStreamFile>,
    expected?: Array<z.infer<typeof entry>>,
    options?: {
      protectAgainstLoss?: boolean;
      signal?: AbortSignal;
      includeSessions?: boolean;
    },
  ): Promise<SnapshotInfo> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const snapshotId = randomBytes(16).toString('hex');
    const metadata: Extract<Manifest, { version: 2 }> = {
      version: 2,
      createdAt: new Date().toISOString(),
      files: [],
    };
    const check = fileValidator(MAX_STREAM);
    for await (const { path, source, size, chunks } of files) {
      const file = descriptor.parse({ path, source, size });
      check(file);
      const index = metadata.files.length;
      const hash = createHash('sha256');
      let block = 0;
      for await (const data of blocks(chunks, size)) {
        signal?.throwIfAborted();
        hash.update(data);
        await this.write(
          `objects/${snapshotId}/${blockId(index, block++)}`,
          data,
          signal,
        );
      }
      const sha256 = hash.digest('hex');
      if (expected && sha256 !== expected[index].sha256)
        throw new Error('Backup source changed');
      metadata.files.push({ ...file, sha256 });
    }
    if (!metadata.files.length) throw new Error('Invalid backup manifest');
    const bytes = Buffer.from(JSON.stringify(metadata));
    if (bytes.length > MAX_MANIFEST)
      throw new Error('Oversized backup manifest');
    if (options?.protectAgainstLoss) {
      await checkBackupHealth(
        this.headerHash,
        metadata,
        this.snapshotIds(),
        (id) => {
          signal?.throwIfAborted();
          return this.readManifest(id);
        },
        options.includeSessions,
      );
    }
    signal?.throwIfAborted();
    await this.write(`snapshots/${snapshotId}.enc`, bytes, signal);
    return info(snapshotId, metadata);
  }

  private readManifest(snapshotId: string): Promise<Manifest>;
  private readManifest(
    snapshotId: string,
    onUnreadable: ((snapshotId: string) => void) | undefined,
  ): Promise<Manifest | undefined>;
  private async readManifest(
    snapshotId: string,
    onUnreadable?: (snapshotId: string) => void,
  ) {
    id.parse(snapshotId);
    const key = `snapshots/${snapshotId}.enc`;
    const data = await read(this.storage, key, MAX_MANIFEST + OVERHEAD);
    try {
      if (data.length > MAX_MANIFEST + OVERHEAD)
        throw new Error('Oversized backup manifest');
      const bytes = unseal(this.#secret, aad(this.repositoryId, key), data);
      return validate(JSON.parse(bytes.toString()));
    } catch (error) {
      if (!onUnreadable) throw error;
      onUnreadable(snapshotId);
      return undefined;
    }
  }

  /** Unauthenticated candidates only; restoreStream authenticates each one. */
  async *snapshotIds(candidatesOnly = false) {
    const snapshots = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.storage.list(
        'snapshots/',
        cursor,
        candidatesOnly,
      );
      for (const key of page.keys) {
        const match = /^snapshots\/([0-9a-f]{32})\.enc$/.exec(key);
        if (!match) throw new Error('Invalid snapshot key');
        const snapshotId = match[1];
        if (!snapshots.has(snapshotId)) {
          snapshots.add(snapshotId);
          yield snapshotId;
        }
      }
      cursor = page.nextCursor;
      if (cursor !== undefined) {
        if (cursors.has(cursor)) throw new Error('Repeated backup cursor');
        cursors.add(cursor);
      }
    } while (cursor !== undefined);
  }

  async list(
    onUnreadable?: (snapshotId: string) => void,
  ): Promise<SnapshotInfo[]> {
    const snapshots: SnapshotInfo[] = [];
    let unreadable = false;
    for await (const id of this.snapshotIds()) {
      const metadata = await this.readManifest(id, onUnreadable);
      if (metadata) snapshots.push(info(id, metadata));
      else unreadable = true;
    }
    if (unreadable && !snapshots.length)
      throw new Error('No readable backup manifests');
    return snapshots;
  }

  async listStats() {
    const rows = [];
    for await (const id of this.snapshotIds()) {
      const metadata = await this.readManifest(id);
      rows.push({
        ...info(id, metadata),
        logicalBytes: metadata.files.reduce((sum, file) => sum + file.size, 0),
      });
    }
    return spaceStats(rows);
  }

  async restore(snapshotId: string): Promise<BackupFile[]> {
    const metadata = await this.readManifest(snapshotId);
    if (metadata.files.reduce((sum, file) => sum + file.size, 0) > MAX_BUFFERED)
      throw new Error('Backup exceeds buffered restore limit');
    const files: BackupFile[] = [];
    for await (const file of this.streamFiles(snapshotId, metadata)) {
      const data = Buffer.allocUnsafe(file.size);
      let offset = 0;
      for await (const chunk of file.chunks) {
        data.set(chunk, offset);
        offset += chunk.length;
      }
      files.push({ path: file.path, source: file.source, data });
    }
    return files;
  }

  /** Drain each file in order; publish staged output only after both loops finish. */
  async *restoreStream(snapshotId: string): AsyncIterable<BackupStreamFile> {
    yield* this.streamFiles(snapshotId, await this.readManifest(snapshotId));
  }

  private async *streamFiles(snapshotId: string, metadata: Manifest) {
    const { storage, repositoryId } = this;
    const secret = this.#secret;
    for (const [index, file] of metadata.files.entries()) {
      const { path, source, size } = file;
      let complete = false;
      async function* chunks() {
        const hash = createHash('sha256');
        let remaining = size;
        let block = 0;
        do {
          const legacy = 'objectId' in file;
          const objectId = legacy ? file.objectId : blockId(index, block++);
          const length = legacy ? size : Math.min(BLOCK, remaining);
          const key = `objects/${snapshotId}/${objectId}`;
          const bytes = await read(storage, key, length + OVERHEAD);
          if (bytes.length !== length + OVERHEAD)
            throw new Error('Invalid backup length');
          const data = unseal(secret, aad(repositoryId, key), bytes);
          hash.update(data);
          remaining -= length;
          if (!remaining && hash.digest('hex') !== file.sha256)
            throw new Error('Invalid backup digest');
          yield data;
        } while (remaining);
        complete = true;
      }
      const stream = chunks();
      try {
        yield { path, source, size, chunks: stream };
        if (!complete) throw new Error('Incomplete backup file consumption');
      } finally {
        await stream.return();
      }
    }
  }
}
