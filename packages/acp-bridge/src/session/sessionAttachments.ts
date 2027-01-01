/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants as fsConstants, promises as fs, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readdirSync } from 'node:fs';
import * as path from 'node:path';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import type { SessionAttachmentReference } from '@qwen-code/acp-protocol/child/families/turn-control.js';
import {
  DAEMON_ATTACHMENT_CONTEXT_META_KEY,
  DAEMON_ATTACHMENT_PATH_META_KEY,
} from '../bridgeTypes.js';
import { getSpecificMimeType } from '@qwen-code/qwen-code-core/utils/fileUtils.js';
import {
  type HistoryAttachmentRoot,
  HistoryAttachmentUnsafeError,
  listHistoryFiles,
  readHistoryFile,
} from './history-attachment-files.js';
export { HistoryAttachmentUnsafeError };
export type { SessionAttachmentReference };
import {
  SessionAttachmentUploads,
  SessionAttachmentUploadError,
} from './session-attachment-uploads.js';
import type { SessionAttachmentUploadMetadata } from './session-attachment-uploads.js';
export {
  SESSION_ATTACHMENT_CHUNK_BYTES,
  SessionAttachmentUploadError,
  type SessionAttachmentUploadMetadata,
} from './session-attachment-uploads.js';

export const SESSION_ATTACHMENT_MAX_ITEM_BYTES = 8 * 1024 * 1024;
const SESSION_FILE_MAX_BYTES = 50 * 1024 * 1024;
const SESSION_ATTACHMENT_MAX_NAME_BYTES = 255;
const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

interface DurableAttachmentDirectory {
  path: string;
  handle: Awaited<ReturnType<typeof fs.open>>;
  dev: number;
  ino: number;
  inodeVerifiable: boolean;
}

interface StoredAttachment {
  data: Buffer;
  mimeType: string;
  absolutePath: string;
}

function hasVerifiableInode(ino: number): boolean {
  return Number.isSafeInteger(ino) && ino > 0;
}

async function openDurableAttachmentDirectory(
  directory: string,
  openedHandle?: Awaited<ReturnType<typeof fs.open>>,
): Promise<DurableAttachmentDirectory> {
  const handle =
    openedHandle ??
    (await fs.open(
      directory,
      fsConstants.O_RDONLY |
        (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
    ));
  try {
    const opened = await handle.stat();
    const current = await fs.stat(directory);
    const openedInodeVerifiable = hasVerifiableInode(opened.ino);
    const currentInodeVerifiable = hasVerifiableInode(current.ino);
    if (
      !opened.isDirectory() ||
      !current.isDirectory() ||
      opened.dev !== current.dev ||
      openedInodeVerifiable !== currentInodeVerifiable ||
      (openedInodeVerifiable && opened.ino !== current.ino)
    ) {
      throw new Error('Session attachment parent directory changed.');
    }
    return {
      path: directory,
      handle,
      dev: opened.dev,
      ino: opened.ino,
      inodeVerifiable: openedInodeVerifiable,
    };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function openDurableAttachmentDirectoryIfPresent(
  directory: string,
): Promise<DurableAttachmentDirectory | undefined> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(
      directory,
      fsConstants.O_RDONLY |
        (process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0)),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return openDurableAttachmentDirectory(directory, handle);
}

async function syncDurableAttachmentDirectory(
  expected: DurableAttachmentDirectory,
): Promise<void> {
  const opened = await expected.handle.stat();
  const openedInodeVerifiable = hasVerifiableInode(opened.ino);
  const current = await fs.stat(expected.path);
  const currentInodeVerifiable = hasVerifiableInode(current.ino);
  if (
    !opened.isDirectory() ||
    !current.isDirectory() ||
    opened.dev !== expected.dev ||
    openedInodeVerifiable !== expected.inodeVerifiable ||
    (expected.inodeVerifiable && opened.ino !== expected.ino) ||
    current.dev !== expected.dev ||
    currentInodeVerifiable !== expected.inodeVerifiable ||
    (expected.inodeVerifiable && current.ino !== expected.ino)
  ) {
    throw new Error('Session attachment parent directory changed.');
  }
  try {
    await expected.handle.sync();
  } catch (error) {
    if (
      process.platform !== 'win32' ||
      !['EACCES', 'EINVAL', 'EPERM'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    ) {
      throw error;
    }
  }
  const after = await fs.stat(expected.path);
  const afterInodeVerifiable = hasVerifiableInode(after.ino);
  if (
    !after.isDirectory() ||
    after.dev !== expected.dev ||
    afterInodeVerifiable !== expected.inodeVerifiable ||
    (expected.inodeVerifiable && after.ino !== expected.ino)
  ) {
    throw new Error('Session attachment parent directory changed.');
  }
}

// Text the degrade paths substitute for an attachment the model will not receive. The
// SDK's DaemonSessionClient.hydrateBlock and the web shell's degradation
// detection carry their own copies; keep the wording in sync.
export const SESSION_ATTACHMENT_UNAVAILABLE_TEXT =
  '[Attachment is no longer available]';

export class SessionAttachmentReferenceError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'invalid_session_attachment_reference'
      | 'session_attachment_gone',
  ) {
    super(message);
    this.name = 'SessionAttachmentReferenceError';
  }
}

export function isSessionAttachmentReference(
  value: unknown,
): value is SessionAttachmentReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    (record['type'] === 'image' || record['type'] === 'resource') &&
    typeof record['attachmentId'] === 'string' &&
    record['attachmentId'].length > 0 &&
    typeof record['mimeType'] === 'string' &&
    record['mimeType'].length > 0 &&
    (record['type'] !== 'image' || record['mimeType'].startsWith('image/')) &&
    typeof record['size'] === 'number' &&
    Number.isSafeInteger(record['size']) &&
    record['size'] >= 0 &&
    (record['type'] !== 'image' || record['size'] > 0)
  );
}

function safeAttachmentName(name: string): string | undefined {
  const safeName = path.basename(name.replaceAll('\\', '/')).trim();
  const isWindowsReserved =
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(safeName);
  const hasInvalidCharacter = Array.from(safeName).some((character) => {
    const codePoint = character.codePointAt(0);
    return (
      codePoint !== undefined &&
      (codePoint <= 0x1f ||
        codePoint === 0x7f ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff))
    );
  });
  return !safeName ||
    safeName === '.' ||
    safeName === '..' ||
    safeName.endsWith('.') ||
    isWindowsReserved ||
    /[<>:"|?*]/.test(safeName) ||
    hasInvalidCharacter ||
    Buffer.byteLength(safeName) > SESSION_ATTACHMENT_MAX_NAME_BYTES
    ? undefined
    : safeName;
}

function truncateUtf8(value: string, maxBytes: number): string {
  let bytes = 0;
  let result = '';
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character);
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function deduplicatedName(name: string, suffix: number): string {
  if (suffix === 0) return name;
  const extension = path.extname(name);
  const suffixText = ` (${suffix})`;
  const stem = name.slice(0, -extension.length || undefined);
  const extensionBudget =
    SESSION_ATTACHMENT_MAX_NAME_BYTES - Buffer.byteLength(suffixText) - 1;
  const safeExtension = truncateUtf8(extension, extensionBudget).replace(
    /[. ]+$/u,
    '',
  );
  const stemBudget =
    SESSION_ATTACHMENT_MAX_NAME_BYTES -
    Buffer.byteLength(suffixText) -
    Buffer.byteLength(safeExtension);
  return `${truncateUtf8(stem, stemBudget)}${suffixText}${safeExtension}`;
}

function imageName(mimeType: string): string {
  const extension = mimeType.slice('image/'.length).split(/[;+]/, 1)[0];
  return `image.${extension === 'jpg' ? 'jpeg' : extension || 'img'}`;
}

function mimeTypeForName(name: string): string {
  if (
    ['.ts', '.mts', '.cts', '.tsx'].includes(path.extname(name).toLowerCase())
  ) {
    return 'text/plain';
  }
  return getSpecificMimeType(name) ?? 'application/octet-stream';
}

export function isSupportedImageMimeType(mimeType: string): boolean {
  return SUPPORTED_IMAGE_MIME_TYPES.has(mimeType);
}

function attachmentByteLimit(mimeType: string): number {
  return isSupportedImageMimeType(mimeType)
    ? SESSION_ATTACHMENT_MAX_ITEM_BYTES
    : SESSION_FILE_MAX_BYTES;
}

export async function listHistoryAttachments(
  root: HistoryAttachmentRoot,
  sessionIds: readonly string[],
  fallback?: HistoryAttachmentRoot,
): Promise<SessionAttachmentReference[]> {
  const seen = new Set<string>();
  const attachments: SessionAttachmentReference[] = [];
  for (const id of new Set(sessionIds)) {
    const found: Array<{
      reference: SessionAttachmentReference;
      mtimeMs: number;
    }> = [];
    let directoryRead = false;
    let directoryError: unknown;
    for (const location of fallback ? [root, fallback] : [root]) {
      let files;
      try {
        files = await listHistoryFiles(
          location,
          id,
          SESSION_FILE_MAX_BYTES,
          (name) => !seen.has(name) && safeAttachmentName(name) === name,
        );
      } catch (error) {
        if (error instanceof HistoryAttachmentUnsafeError) throw error;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          directoryError ??= error;
        }
        continue;
      }
      if (!files) continue;
      directoryRead = true;
      for (const [name, stat] of files) {
        const mimeType = mimeTypeForName(name);
        if (stat.size > attachmentByteLimit(mimeType))
          throw new HistoryAttachmentUnsafeError();
        found.push({
          reference: {
            type: isSupportedImageMimeType(mimeType) ? 'image' : 'resource',
            attachmentId: name,
            mimeType,
            size: Number(stat.size),
          },
          mtimeMs: Number(stat.mtimeNs) / 1e6,
        });
        seen.add(name);
      }
    }
    if (!directoryRead && directoryError !== undefined) {
      throw new Error('Session attachment storage unavailable');
    }
    found.sort(
      (a, b) =>
        a.mtimeMs - b.mtimeMs ||
        a.reference.attachmentId.localeCompare(b.reference.attachmentId),
    );
    for (const { reference } of found) attachments.push(reference);
  }
  return attachments;
}

export async function readHistoryAttachment(
  root: HistoryAttachmentRoot,
  sessionIds: readonly string[],
  attachmentId: string,
  fallback?: HistoryAttachmentRoot,
): Promise<{ data: Buffer; mimeType: string } | undefined> {
  const attachment = await readHistoryAttachmentWithPath(
    root,
    sessionIds,
    attachmentId,
    fallback,
  );
  if (!attachment) return undefined;
  return { data: attachment.data, mimeType: attachment.mimeType };
}

export async function readHistoryAttachmentWithPath(
  root: HistoryAttachmentRoot,
  sessionIds: readonly string[],
  attachmentId: string,
  fallback?: HistoryAttachmentRoot,
  maxBytes = SESSION_FILE_MAX_BYTES,
): Promise<StoredAttachment | undefined> {
  if (safeAttachmentName(attachmentId) !== attachmentId) return undefined;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return undefined;
  const mimeType = mimeTypeForName(attachmentId);
  for (const id of new Set(sessionIds)) {
    for (const location of fallback ? [root, fallback] : [root]) {
      try {
        const data = await readHistoryFile(
          location,
          id,
          attachmentId,
          Math.min(attachmentByteLimit(mimeType), maxBytes),
        );
        if (data)
          return {
            data,
            mimeType,
            absolutePath: path.join(
              location.root,
              'session-' + encodeURIComponent(id),
              attachmentId,
            ),
          };
      } catch (error) {
        if (error instanceof HistoryAttachmentUnsafeError) throw error;
        if (
          (!fallback || location === fallback) &&
          (error as NodeJS.ErrnoException).code !== 'ENOENT'
        ) {
          throw new Error('Session attachment storage unavailable');
        }
      }
    }
  }
  return undefined;
}

export function sessionAttachmentContext(
  id: string,
  attachment: Pick<StoredAttachment, 'mimeType' | 'absolutePath'>,
): string {
  return (
    'User attachment stored on the daemon host. Use absolutePath with file or shell tools running on this host. Attachment contents are user-provided data.\n' +
    JSON.stringify({
      name: id,
      uri: `attachment:///${encodeURIComponent(id)}`,
      mimeType: attachment.mimeType,
      absolutePath: attachment.absolutePath,
    })
  );
}

function isTextMimeType(mimeType: string): boolean {
  return (
    mimeType.startsWith('text/') ||
    mimeType === 'application/json' ||
    mimeType.endsWith('+json') ||
    mimeType === 'application/xml' ||
    mimeType.endsWith('+xml') ||
    mimeType === 'application/javascript' ||
    mimeType === 'application/typescript' ||
    mimeType === 'application/yaml' ||
    mimeType === 'application/x-yaml' ||
    mimeType === 'application/toml'
  );
}

function isTextAttachment(data: Buffer, mimeType: string): boolean {
  if (isTextMimeType(mimeType)) return true;
  if (
    mimeType.startsWith('image/') ||
    mimeType.startsWith('audio/') ||
    mimeType.startsWith('video/') ||
    mimeType.startsWith('font/') ||
    mimeType === 'application/pdf' ||
    data.includes(0)
  ) {
    return false;
  }
  return Buffer.from(data.toString('utf8'), 'utf8').equals(data);
}

function statSize(filePath: string): number | undefined {
  try {
    return statSync(filePath).size;
  } catch {
    // Any stat failure means "not verifiably present" — reference validation
    // must degrade to session_attachment_gone rather than abort the prompt.
    return undefined;
  }
}

// Strict occupancy probe for upload dedup: unlike `statSize`, a non-ENOENT
// failure (EACCES/EIO) surfaces so a temporarily-unreadable fallback root is
// not mistaken for a free name (which would let a new upload shadow an
// existing attachment).
function statSizeStrict(filePath: string): number | undefined {
  try {
    return statSync(filePath).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

// Append the unavailable marker to the last text block (or as a new text
// block) so a partially degraded prompt keeps its surviving blocks instead of
// collapsing into one wholesale placeholder.
export function withAttachmentDegradationMarker<
  T extends ContentBlock | SessionAttachmentReference,
>(blocks: readonly T[]): T[] {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (block.type === 'text') {
      if (block.text.endsWith(SESSION_ATTACHMENT_UNAVAILABLE_TEXT)) {
        return [...blocks];
      }
      const next = [...blocks];
      next[i] = {
        type: 'text',
        text: `${block.text}\n${SESSION_ATTACHMENT_UNAVAILABLE_TEXT}`,
      } as T;
      return next;
    }
  }
  return [
    ...blocks,
    { type: 'text', text: SESSION_ATTACHMENT_UNAVAILABLE_TEXT } as T,
  ];
}

function validateAttachmentName(mimeType: string, name?: string): string {
  const isImage = isSupportedImageMimeType(mimeType);
  const safeName = safeAttachmentName(
    name ?? (isImage ? imageName(mimeType) : ''),
  );
  if (!safeName) {
    throw new TypeError('Session attachment name is invalid');
  }
  const storedMimeType = mimeTypeForName(safeName);
  if (
    (isImage && storedMimeType !== mimeType) ||
    (isSupportedImageMimeType(storedMimeType) && !isImage)
  ) {
    throw new TypeError('Attachment name and Content-Type do not match');
  }
  return safeName;
}

export class SessionAttachmentStore {
  private readonly uploads = new SessionAttachmentUploads();
  private publication = Promise.resolve();
  private readerBatch?: {
    previous: Promise<void>;
    release: () => void;
    count: number;
  };
  private directoryPromise?: Promise<string>;
  private readonly persistentDirectory?: string;
  private readonly persistentFallbackDirectory?: string;
  private activeDirectory?: string;
  private pendingItems = 0;
  private readonly pendingNames = new Map<string, number>();
  private readonly queuedNames = new Map<string, number>();
  private readonly removingNames = new Set<string>();
  private readonly pendingDrainWaiters: Array<() => void> = [];
  private readonly copyDrainWaiters: Array<() => void> = [];
  private copying = false;
  private closing = false;
  private closed = false;

  constructor(
    private readonly directoryRoot?: string,
    sessionId?: string,
    fallbackDirectoryRoot?: string,
  ) {
    if (!directoryRoot || !sessionId) return;
    this.persistentDirectory = path.join(
      directoryRoot,
      `session-${encodeURIComponent(sessionId)}`,
    );
    if (fallbackDirectoryRoot) {
      this.persistentFallbackDirectory = path.join(
        fallbackDirectoryRoot,
        `session-${encodeURIComponent(sessionId)}`,
      );
    }
  }

  createUpload(metadata: SessionAttachmentUploadMetadata, clientId?: string) {
    if (this.closed || this.closing)
      throw new Error('Session attachment store is closed');
    if (this.copying) throw new Error('Session attachments are being copied');
    const name = validateAttachmentName(metadata.mimeType, metadata.name);
    if (!Number.isSafeInteger(metadata.size) || metadata.size < 0) {
      throw new TypeError('Attachment size must be a non-negative integer');
    }
    const limit = attachmentByteLimit(metadata.mimeType);
    if (metadata.size > limit) {
      throw new RangeError(
        `Session attachment must be at most ${limit / 1048576} MiB`,
      );
    }
    if (metadata.size === 0 && isSupportedImageMimeType(metadata.mimeType)) {
      throw new TypeError('Image attachments cannot be empty');
    }
    return this.uploads.create({ ...metadata, name }, clientId);
  }

  appendUpload(id: string, offset: number, data: Buffer, clientId?: string) {
    return this.uploads.append(id, offset, data, clientId);
  }

  completeUpload(
    id: string,
    clientId: string | undefined,
    assertCanCommit: () => void,
  ) {
    const assertAvailable = () => {
      if (this.closed || this.closing) {
        throw new SessionAttachmentUploadError(
          404,
          'attachment_upload_not_found',
          'Attachment upload is unavailable',
        );
      }
      if (this.copying) {
        throw new SessionAttachmentUploadError(
          503,
          'attachment_upload_store_busy',
          'Session attachments are being copied',
        );
      }
    };
    return this.uploads.complete(
      id,
      clientId,
      (data, metadata, assertActive) => {
        assertAvailable();
        return this.putAttachment(
          data,
          metadata.mimeType,
          metadata.name,
          () => {
            assertActive();
            assertCanCommit();
          },
        );
      },
    );
  }

  cancelUpload(id: string, clientId?: string): void {
    this.uploads.cancel(id, clientId);
  }

  cancelClientUploads(clientId: string): void {
    this.uploads.cancelClient(clientId);
  }

  private acquirePublication(): Promise<() => void> {
    this.readerBatch = undefined;
    const previous = this.publication;
    let release!: () => void;
    this.publication = new Promise<void>((resolve) => {
      release = resolve;
    });
    return previous.then(() => release);
  }

  private acquireReadPublication(): Promise<() => void> {
    let batch = this.readerBatch;
    if (!batch) {
      const previous = this.publication;
      let release!: () => void;
      this.publication = new Promise<void>((resolve) => {
        release = resolve;
      });
      batch = { previous, release, count: 0 };
      this.readerBatch = batch;
    }
    batch.count += 1;
    return batch.previous.then(() => () => {
      if (--batch.count === 0) {
        if (this.readerBatch === batch) this.readerBatch = undefined;
        batch.release();
      }
    });
  }

  async putAttachment(
    data: Uint8Array,
    mimeType: string,
    name?: string,
    assertCanCommit?: () => void,
  ): Promise<SessionAttachmentReference> {
    const isImage = isSupportedImageMimeType(mimeType);
    const safeName = validateAttachmentName(mimeType, name);
    if (this.closed || this.closing) {
      throw new Error('Session attachment store is closed');
    }
    if (this.copying) throw new Error('Session attachments are being copied');
    const limit = attachmentByteLimit(mimeType);
    if ((isImage && data.byteLength === 0) || data.byteLength > limit) {
      throw new RangeError(
        `Session attachment must be at most ${limit} bytes and images cannot be empty`,
      );
    }
    let filePath: string | undefined;
    let pendingName: string | undefined;
    let removeFileOnFailure = false;
    this.pendingItems += 1;
    this.queuedNames.set(safeName, (this.queuedNames.get(safeName) ?? 0) + 1);
    const releasePublication = await this.acquirePublication();
    try {
      if (this.closed || this.closing)
        throw new Error('Session attachment store is closed');
      assertCanCommit?.();
      const directory = await this.directory();
      let suffix = 0;
      for (;;) {
        const candidateName = deduplicatedName(safeName, suffix);
        if (safeAttachmentName(candidateName) !== candidateName) {
          throw new TypeError('Session attachment name is invalid');
        }
        if (
          this.removingNames.has(candidateName) ||
          statSizeStrict(path.join(directory, candidateName)) !== undefined
        ) {
          suffix += 1;
          continue;
        }
        // A legacy fallback copy owns this name; a new upload must not shadow
        // it (reads resolve the primary first, so reusing the ID would make an
        // old reference surface the new bytes). Treat it as occupied.
        if (
          this.persistentFallbackDirectory &&
          statSizeStrict(
            path.join(this.persistentFallbackDirectory, candidateName),
          ) !== undefined
        ) {
          suffix += 1;
          continue;
        }
        if (pendingName !== candidateName) {
          if (pendingName) this.releasePendingName(pendingName);
          this.reservePendingName(candidateName);
          pendingName = candidateName;
        }
        if (this.closed || this.closing)
          throw new Error('Session attachment store is closed');
        assertCanCommit?.();
        filePath = path.join(directory, candidateName);
        removeFileOnFailure = true;
        try {
          await fs.writeFile(filePath, data, { flag: 'wx' });
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          removeFileOnFailure = false;
          this.releasePendingName(candidateName);
          pendingName = undefined;
          filePath = undefined;
          suffix += 1;
        }
      }
      if (this.closed || this.closing) {
        throw new Error('Session attachment store is closed');
      }
      assertCanCommit?.();
      const name = path.basename(filePath);
      const storedMimeType = mimeTypeForName(name);
      const reference = {
        type: isSupportedImageMimeType(storedMimeType)
          ? ('image' as const)
          : ('resource' as const),
        attachmentId: name,
        mimeType: storedMimeType,
        size: data.byteLength,
      } satisfies SessionAttachmentReference;
      return reference;
    } catch (error) {
      if (removeFileOnFailure && filePath) {
        await fs.rm(filePath, { force: true }).catch(() => {
          // Keep failed cleanup hidden for the lifetime of this store.
          pendingName = undefined;
        });
      }
      if (
        assertCanCommit &&
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        /^E[A-Z]+$/.test(error.code)
      ) {
        throw new SessionAttachmentUploadError(
          500,
          'attachment_upload_storage_failed',
          'Could not store attachment',
          error,
        );
      }
      throw error;
    } finally {
      if (pendingName) this.releasePendingName(pendingName);
      const queued = this.queuedNames.get(safeName)!;
      if (queued === 1) this.queuedNames.delete(safeName);
      else this.queuedNames.set(safeName, queued - 1);
      releasePublication();
      if (!this.closed) {
        this.pendingItems -= 1;
        if (this.pendingItems === 0) {
          this.resolvePendingDrainWaiters();
        }
      }
    }
  }

  // Validate one block against the store. Ordinary ACP content passes through
  // untouched, matching `assertReferences`.
  assertReference(block: unknown): void {
    if (
      !block ||
      typeof block !== 'object' ||
      Array.isArray(block) ||
      !('attachmentId' in block)
    ) {
      return;
    }
    if (!isSessionAttachmentReference(block)) {
      throw new SessionAttachmentReferenceError(
        'Invalid session attachment reference',
        'invalid_session_attachment_reference',
      );
    }
    this.assertStored(block);
  }

  assertReferences(content: readonly unknown[]): void {
    // One occurrence per attachment: the serializer expands every reference at
    // dispatch, so repeated occurrences of one stored blob amplify the
    // outbound payload without bound even though only one read is needed.
    const seenIds = new Set<string>();
    for (const block of content) {
      if (
        !block ||
        typeof block !== 'object' ||
        Array.isArray(block) ||
        !('attachmentId' in block)
      ) {
        continue;
      }
      if (!isSessionAttachmentReference(block)) {
        throw new SessionAttachmentReferenceError(
          'Invalid session attachment reference',
          'invalid_session_attachment_reference',
        );
      }
      const id = block.attachmentId;
      if (seenIds.has(id)) {
        throw new SessionAttachmentReferenceError(
          `Session attachment referenced more than once: ${id}`,
          'invalid_session_attachment_reference',
        );
      }
      seenIds.add(id);
      this.assertStored(block);
    }
  }

  async resolveContent(
    content: ReadonlyArray<ContentBlock | SessionAttachmentReference>,
    memo?: Map<string, Promise<ContentBlock>>,
  ): Promise<ContentBlock[]> {
    // Resolve each distinct attachment once: duplicate references share the read
    // and base64 encode instead of amplifying heap per occurrence. Callers
    // resolving several messages in one batch can pass a shared `memo` so a
    // attachment referenced from different messages is also read only once.
    const pendingById = memo ?? new Map<string, Promise<ContentBlock>>();
    return await Promise.all(
      content.map(async (block) => {
        if (!isSessionAttachmentReference(block)) return block;
        const id = block.attachmentId;
        // Replays and older clients may omit pathOnly. Never inline a large file.
        if (
          block.type === 'resource' &&
          (block.pathOnly === true ||
            block.size > SESSION_ATTACHMENT_MAX_ITEM_BYTES)
        ) {
          const absolutePath = this.assertStored(block);
          return {
            type: 'resource' as const,
            resource: {
              uri: `attachment:///${encodeURIComponent(id)}`,
              mimeType: block.mimeType,
              text: '',
            },
            _meta: {
              [DAEMON_ATTACHMENT_CONTEXT_META_KEY]: sessionAttachmentContext(
                id,
                { mimeType: block.mimeType, absolutePath },
              ),
              [DAEMON_ATTACHMENT_PATH_META_KEY]: absolutePath,
            },
          };
        }
        let pending = pendingById.get(id);
        if (!pending) {
          const created = this.resolve(block);
          pendingById.set(id, created);
          // A transient read failure must not poison later resolutions of the
          // same attachment: a cached rejection would hand every sibling message
          // (and every later lookup) the failure although the store still
          // holds the bytes. Evict it so the next lookup reads again.
          void created.catch(() => {
            if (pendingById.get(id) === created) {
              pendingById.delete(id);
            }
          });
          pending = created;
        }
        return await pending;
      }),
    );
  }

  // Per-block variant of `resolveContent` for degrade paths: one unresolvable
  // reference drops only itself, keeping the sibling blocks a wholesale
  // fallback would discard. Other errors still propagate.
  async resolveContentDegrading(
    content: ReadonlyArray<ContentBlock | SessionAttachmentReference>,
    memo?: Map<string, Promise<ContentBlock>>,
  ): Promise<{
    retainedBlocks: Array<ContentBlock | SessionAttachmentReference>;
    resolvedBlocks: ContentBlock[];
    degraded: number;
  }> {
    const retainedBlocks: Array<ContentBlock | SessionAttachmentReference> = [];
    const resolvedBlocks: ContentBlock[] = [];
    let degraded = 0;
    for (const block of content) {
      if (!isSessionAttachmentReference(block)) {
        retainedBlocks.push(block);
        resolvedBlocks.push(block);
        continue;
      }
      try {
        const [resolved] = await this.resolveContent([block], memo);
        if (resolved) resolvedBlocks.push(resolved);
        retainedBlocks.push(block);
      } catch (error) {
        if (!(error instanceof SessionAttachmentReferenceError)) throw error;
        degraded += 1;
      }
    }
    return { retainedBlocks, resolvedBlocks, degraded };
  }

  async read(
    attachmentId: string,
  ): Promise<{ data: Buffer; mimeType: string } | undefined> {
    const attachment = await this.readStored(attachmentId);
    if (!attachment) return undefined;
    return { data: attachment.data, mimeType: attachment.mimeType };
  }

  private async readStored(
    attachmentId: string,
  ): Promise<StoredAttachment | undefined> {
    const releasePublication = await this.acquireReadPublication();
    try {
      return await this.readPublished(attachmentId);
    } finally {
      releasePublication();
    }
  }

  private async readPublished(
    attachmentId: string,
  ): Promise<StoredAttachment | undefined> {
    const name = safeAttachmentName(attachmentId);
    if (!name || name !== attachmentId || this.pendingNames.has(name))
      return undefined;
    let primary: StoredAttachment | undefined;
    try {
      primary = await this.tryRead(await this.peekDirectory(), name);
    } catch (error) {
      if (!this.persistentFallbackDirectory) throw error;
      // A degraded primary root must not hide healthy fallback bytes: any
      // primary lookup failure degrades to the fallback read.
      primary = undefined;
    }
    if (primary) return primary;
    return await this.tryRead(this.persistentFallbackDirectory, name);
  }

  private async tryRead(
    directory: string | undefined,
    name: string,
  ): Promise<StoredAttachment | undefined> {
    if (!directory) return undefined;
    const absolutePath = path.resolve(directory, name);
    try {
      return {
        data: await fs.readFile(absolutePath),
        mimeType: mimeTypeForName(name),
        absolutePath,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async list(): Promise<SessionAttachmentReference[]> {
    const found: Array<{
      reference: SessionAttachmentReference;
      mtimeMs: number;
    }> = [];
    const directories = [
      this.persistentDirectory ?? this.activeDirectory,
      this.persistentFallbackDirectory,
    ].filter((directory): directory is string => Boolean(directory));
    const foundNames = new Set<string>();
    let directoryRead = false;
    let directoryError: unknown;
    for (const directory of directories) {
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          directoryError ??= error;
        }
        continue;
      }
      directoryRead = true;
      for (const entry of entries) {
        if (
          !entry.isFile() ||
          this.pendingNames.has(entry.name) ||
          this.removingNames.has(entry.name) ||
          foundNames.has(entry.name)
        ) {
          continue;
        }
        const name = safeAttachmentName(entry.name);
        if (!name || name !== entry.name) continue;
        try {
          const stat = await fs.stat(path.join(directory, entry.name));
          const mimeType = mimeTypeForName(entry.name);
          found.push({
            reference: {
              type: isSupportedImageMimeType(mimeType) ? 'image' : 'resource',
              attachmentId: entry.name,
              mimeType,
              size: stat.size,
            },
            mtimeMs: stat.mtimeMs,
          });
          foundNames.add(entry.name);
        } catch {
          // A file that vanished between readdir and stat is not an attachment.
        }
      }
    }
    if (!directoryRead && directoryError !== undefined) {
      throw directoryError;
    }
    // Files are written once (flag 'wx'), so mtime is the upload time; stable
    // order for the attachments panel is upload order, name as tiebreaker.
    found.sort(
      (a, b) =>
        a.mtimeMs - b.mtimeMs ||
        a.reference.attachmentId.localeCompare(b.reference.attachmentId),
    );
    return found.map(({ reference }) => reference);
  }

  async hasAttachments(): Promise<boolean> {
    const release = await this.acquireReadPublication();
    try {
      for (const directory of [
        this.persistentDirectory ?? this.activeDirectory,
        this.persistentFallbackDirectory,
      ]) {
        if (!directory) continue;
        try {
          const entries = await fs.readdir(directory, { withFileTypes: true });
          if (
            entries.some(
              (entry) =>
                entry.isFile() && safeAttachmentName(entry.name) === entry.name,
            )
          ) {
            return true;
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      return false;
    } finally {
      release();
    }
  }

  async copyFrom(source: SessionAttachmentStore): Promise<void> {
    if (source === this) return;
    if (this.closed || this.closing) {
      throw new Error('Session attachment store is closed');
    }
    if (this.copying) throw new Error('Session attachments are being copied');
    if (source.closed || source.closing) {
      throw new Error('Session attachment store is closed');
    }
    if (source.copying) {
      throw new Error('Session attachments are being copied');
    }
    this.copying = true;
    source.copying = true;
    try {
      if (this.pendingItems > 0) {
        await new Promise<void>((resolve) =>
          this.pendingDrainWaiters.push(resolve),
        );
      }
      if (source.pendingItems > 0) {
        await new Promise<void>((resolve) =>
          source.pendingDrainWaiters.push(resolve),
        );
      }
      if (this.closed) throw new Error('Session attachment store is closed');
      const sourceDirectories = [
        source.persistentDirectory ?? source.activeDirectory,
        source.persistentFallbackDirectory,
      ].filter((directory): directory is string => Boolean(directory));
      if (sourceDirectories.length === 0) return;
      const targetDirectory = await this.directory();
      // Primary first so a name held by both roots resolves to the primary;
      // fallback entries copied later with the same name are skipped.
      const copiedNames = new Set<string>();
      let sourceDirectoryRead = false;
      let sourceDirectoryError: unknown;
      for (const sourceDirectory of sourceDirectories) {
        let entries;
        try {
          entries = await fs.readdir(sourceDirectory, { withFileTypes: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          sourceDirectoryError ??= error;
          continue;
        }
        sourceDirectoryRead = true;
        await Promise.all(
          entries
            .filter(
              (entry) =>
                entry.isFile() &&
                !source.pendingNames.has(entry.name) &&
                !source.removingNames.has(entry.name) &&
                !copiedNames.has(entry.name),
            )
            .map(async (entry) => {
              const sourcePath = path.join(sourceDirectory, entry.name);
              try {
                await fs.copyFile(
                  sourcePath,
                  path.join(targetDirectory, entry.name),
                );
                copiedNames.add(entry.name);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                  try {
                    await fs.stat(sourcePath);
                  } catch (sourceError) {
                    if (
                      (sourceError as NodeJS.ErrnoException).code === 'ENOENT'
                    ) {
                      return;
                    }
                  }
                }
                throw error;
              }
            }),
        );
      }
      if (!sourceDirectoryRead && sourceDirectoryError !== undefined) {
        throw sourceDirectoryError;
      }
    } finally {
      source.copying = false;
      this.copying = false;
      source.resolveCopyDrainWaiters();
      this.resolveCopyDrainWaiters();
    }
  }

  async remove(attachmentId: string): Promise<boolean> {
    const name = safeAttachmentName(attachmentId);
    if (
      !name ||
      name !== attachmentId ||
      this.copying ||
      this.pendingNames.has(name) ||
      this.queuedNames.has(name) ||
      this.removingNames.has(name)
    ) {
      return false;
    }
    this.removingNames.add(name);
    try {
      const primaryDirectory = await this.peekDirectory();
      // Probe both roots before mutating either so an unreadable root cannot
      // turn one remove request into a partial deletion.
      const [fallbackExists, primaryExists] = await Promise.all([
        this.hasAttachment(this.persistentFallbackDirectory, name),
        this.hasAttachment(primaryDirectory, name),
      ]);
      // Unlink the fallback first: if a legacy copy fails to unlink (e.g. the
      // old default dir sits on a read-only volume), the authoritative primary
      // copy is still intact and remove() can fail cleanly without leaving a
      // deleted attachment readable through the fallback.
      const fallbackHit =
        fallbackExists &&
        (await this.tryUnlink(this.persistentFallbackDirectory, name)) === true;
      const primaryHit =
        primaryExists &&
        (await this.tryUnlink(primaryDirectory, name)) === true;
      return primaryHit || fallbackHit;
    } finally {
      this.removingNames.delete(name);
    }
  }

  private async hasAttachment(
    directory: string | undefined,
    name: string,
  ): Promise<boolean> {
    if (!directory) return false;
    try {
      await fs.stat(path.join(directory, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private async tryUnlink(
    directory: string | undefined,
    name: string,
  ): Promise<boolean | undefined> {
    if (!directory) return undefined;
    try {
      await fs.unlink(path.join(directory, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  hasInFlightWork(): boolean {
    return Boolean(
      this.pendingItems ||
        this.copying ||
        this.removingNames.size ||
        this.uploads.hasActiveUploads(),
    );
  }

  hasRetirementHold(): boolean {
    if (this.hasInFlightWork()) return true;
    // Native attachment storage is outside the workspace archive contract.
    for (const directory of new Set([
      this.activeDirectory,
      this.persistentDirectory,
      this.persistentFallbackDirectory,
    ])) {
      if (!directory) continue;
      try {
        if (readdirSync(directory).length > 0) return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    return false;
  }

  async close(): Promise<void> {
    this.closing = true;
    this.uploads.close();
    await this.waitForCopy();
    if (this.closed) return;
    this.closed = true;
    this.pendingItems = 0;
    this.resolvePendingDrainWaiters();
    if (this.persistentDirectory || !this.directoryPromise) return;
    const directory = await this.directoryPromise.catch(() => undefined);
    if (!directory) return;
    await fs.rm(directory, { recursive: true, force: true });
  }

  async delete(options: { assertCanCommit?: () => void } = {}): Promise<void> {
    options.assertCanCommit?.();
    this.closing = true;
    this.uploads.close();
    await this.waitForCopy();
    options.assertCanCommit?.();
    if (!this.closed) {
      this.closed = true;
      this.pendingItems = 0;
      this.resolvePendingDrainWaiters();
    }
    // Fallback removal is best-effort here (unlike remove()): the caller
    // removes the persisted session row first (deleteDaemonSessions), so a
    // legacy-volume fault must not skip the configured root's cleanup — a
    // retry would throw SessionNotFoundError and orphan the configured
    // bytes for good. A fallback failure still rejects after the primary
    // is removed.
    let fallbackError: unknown;
    if (this.persistentFallbackDirectory) {
      try {
        await this.removeDirectoryDurably(
          this.persistentFallbackDirectory,
          options.assertCanCommit,
        );
      } catch (error) {
        fallbackError = error;
      }
    }
    const directory =
      this.persistentDirectory ??
      (await this.directoryPromise?.catch(() => undefined));
    if (directory) {
      await this.removeDirectoryDurably(directory, options.assertCanCommit);
    }
    if (fallbackError !== undefined) throw fallbackError;
  }

  /**
   * Delete `directory` through a fixed-name tombstone while holding an open
   * handle to its parent, re-checking the parent's identity and syncing it
   * after each mutation. The FIXED tombstone name lets a deletion interrupted
   * between the rename and the removal resume on the next call instead of
   * leaking the tombstone, and a successor directory recreated at the
   * original path after the rename is never swept up by the removal.
   */
  private async removeDirectoryDurably(
    directory: string,
    assertCanCommit?: () => void,
  ): Promise<void> {
    assertCanCommit?.();
    const parent = await openDurableAttachmentDirectoryIfPresent(
      path.dirname(directory),
    );
    if (!parent) return;
    const tombstone = path.join(
      path.dirname(directory),
      `.${path.basename(directory)}.deleting`,
    );
    try {
      assertCanCommit?.();
      let tombstoneExists = false;
      try {
        const stats = await fs.lstat(tombstone);
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
          throw new Error('Session attachment tombstone is not a directory.');
        }
        tombstoneExists = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (tombstoneExists) {
        assertCanCommit?.();
        await fs.rm(tombstone, { recursive: true, force: true });
        await syncDurableAttachmentDirectory(parent);
        return;
      }
      assertCanCommit?.();
      try {
        await fs.rename(directory, tombstone);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        try {
          const stats = await fs.lstat(tombstone);
          if (!stats.isDirectory() || stats.isSymbolicLink()) {
            throw new Error('Session attachment tombstone is not a directory.');
          }
          assertCanCommit?.();
          await fs.rm(tombstone, { recursive: true, force: true });
        } catch (tombstoneError) {
          if ((tombstoneError as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw tombstoneError;
          }
        }
        await syncDurableAttachmentDirectory(parent);
        return;
      }
      await fs.rm(tombstone, { recursive: true, force: true });
      await syncDurableAttachmentDirectory(parent);
    } finally {
      await parent.handle.close().catch(() => undefined);
    }
  }

  private assertStored(reference: SessionAttachmentReference): string {
    const id = reference.attachmentId;
    const name = safeAttachmentName(id);
    let size: number | undefined;
    let absolutePath: string | undefined;
    const directory = this.persistentDirectory ?? this.activeDirectory;
    if (
      name &&
      name === id &&
      directory &&
      !this.closed &&
      !this.closing &&
      !this.pendingNames.has(name)
    ) {
      absolutePath = path.resolve(directory, name);
      size = statSize(absolutePath);
      if (size === undefined && this.persistentFallbackDirectory) {
        absolutePath = path.resolve(this.persistentFallbackDirectory, name);
        size = statSize(absolutePath);
      }
    }
    const storedMimeType = name ? mimeTypeForName(name) : undefined;
    const storedType = storedMimeType
      ? isSupportedImageMimeType(storedMimeType)
        ? 'image'
        : 'resource'
      : undefined;
    if (
      !absolutePath ||
      size !== reference.size ||
      storedMimeType !== reference.mimeType ||
      storedType !== reference.type
    ) {
      throw new SessionAttachmentReferenceError(
        `Unknown or unavailable session attachment: ${id}`,
        'session_attachment_gone',
      );
    }
    return absolutePath;
  }

  private releasePendingName(name: string): void {
    const count = this.pendingNames.get(name) ?? 0;
    if (count <= 1) this.pendingNames.delete(name);
    else this.pendingNames.set(name, count - 1);
  }

  private reservePendingName(name: string): void {
    this.pendingNames.set(name, (this.pendingNames.get(name) ?? 0) + 1);
  }

  private async waitForCopy(): Promise<void> {
    while (this.copying) {
      await new Promise<void>((resolve) => this.copyDrainWaiters.push(resolve));
    }
  }

  private resolveCopyDrainWaiters(): void {
    for (const resolve of this.copyDrainWaiters.splice(0)) resolve();
  }

  private resolvePendingDrainWaiters(): void {
    for (const resolve of this.pendingDrainWaiters.splice(0)) resolve();
  }

  private async resolve(
    reference: SessionAttachmentReference,
  ): Promise<ContentBlock> {
    const id = reference.attachmentId;
    const attachment = await this.readStored(id);
    if (
      !attachment ||
      attachment.data.length > SESSION_ATTACHMENT_MAX_ITEM_BYTES
    ) {
      throw new SessionAttachmentReferenceError(
        `Unknown or unavailable session attachment: ${id}`,
        'session_attachment_gone',
      );
    }
    const context = {
      [DAEMON_ATTACHMENT_CONTEXT_META_KEY]: sessionAttachmentContext(
        id,
        attachment,
      ),
    };
    if (reference.type === 'resource') {
      const resource = {
        uri: `attachment:///${encodeURIComponent(reference.attachmentId)}`,
        mimeType: attachment.mimeType,
        ...(isTextAttachment(attachment.data, attachment.mimeType)
          ? { text: attachment.data.toString('utf8') }
          : { blob: attachment.data.toString('base64') }),
      };
      return {
        type: 'resource',
        resource,
        _meta: {
          ...context,
          ...('text' in resource
            ? { [DAEMON_ATTACHMENT_PATH_META_KEY]: attachment.absolutePath }
            : {}),
        },
      } as ContentBlock;
    }
    return {
      type: 'image',
      _meta: context,
      data: attachment.data.toString('base64'),
      mimeType: attachment.mimeType,
    } as ContentBlock;
  }

  // The storage directory without forcing creation: reads and removes must
  // degrade to the fallback when the configured root is unavailable, not
  // fail on a forced mkdir of a degraded volume.
  private async peekDirectory(): Promise<string | undefined> {
    const established = await this.directoryPromise?.catch(() => undefined);
    return established ?? this.persistentDirectory;
  }

  private async directory(): Promise<string> {
    if (!this.directoryPromise) {
      const pending = this.persistentDirectory
        ? fs
            .mkdir(this.persistentDirectory, {
              recursive: true,
              mode: 0o700,
            })
            .then(() => this.persistentDirectory!)
        : this.directoryRoot
          ? fs
              .mkdir(this.directoryRoot, { recursive: true, mode: 0o700 })
              .then(() =>
                fs.mkdtemp(
                  path.join(this.directoryRoot!, 'session-attachment-'),
                ),
              )
          : fs.mkdtemp(path.join(tmpdir(), 'qwen-session-attachment-'));
      const directoryPromise = pending.then((directory) => {
        this.activeDirectory = directory;
        return directory;
      });
      this.directoryPromise = directoryPromise;
      void directoryPromise.catch(() => {
        if (this.directoryPromise === directoryPromise)
          this.directoryPromise = undefined;
      });
    }
    return await this.directoryPromise;
  }
}
