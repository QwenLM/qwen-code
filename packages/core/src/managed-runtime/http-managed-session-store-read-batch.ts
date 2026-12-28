/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MANAGED_MESSAGE_INLINE_BYTES,
  MANAGED_MESSAGE_READ_BATCH_SIZE,
} from './managed-message-chunks.js';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from './http-managed-session-store-wire.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

interface ResourceReader {
  readResource(ref: ManagedSessionDurableRef): Promise<Buffer>;
  /** Undefined when the store does not serve these resources as a batch. */
  readMessageBatch(
    refs: readonly ManagedSessionDurableRef[],
  ): Promise<Buffer[] | undefined>;
}

interface QueuedRead {
  readonly ref: ManagedSessionDurableRef;
  readonly resolve: (bytes: Buffer) => void;
  readonly reject: (error: unknown) => void;
}

/** Whether a batch failed over one resource, which says nothing of the rest. */
function isResourceFailure(error: unknown): boolean {
  return error instanceof ManagedSessionStoreHttpError
    ? error.remoteCode === 'managed_session_resource_not_found' ||
        error.remoteCode === 'managed_session_resource_corrupt'
    : !(error instanceof ManagedSessionStoreTransportError);
}

/**
 * Sends the resource reads a Session issues together as batch requests. Every
 * read keeps the answer it would get on its own.
 */
export class ResourceReadBatcher {
  private readonly queue = new Map<string, QueuedRead>();
  private unsupported = false;

  constructor(private readonly reader: ResourceReader) {}

  read(ref: ManagedSessionDurableRef): Promise<Buffer> {
    if (
      this.unsupported ||
      ref.byteLength > MANAGED_MESSAGE_INLINE_BYTES ||
      // A Shell's outcome can be an external object, which a batch refuses.
      ref.kind === 'managed-tool-outcome' ||
      this.queue.has(ref.resourceId)
    )
      return this.reader.readResource(ref);
    return new Promise((resolve, reject) => {
      this.queue.set(ref.resourceId, { ref, resolve, reject });
      // The tick runs once the pending promise callbacks have, so the reads
      // that follow from one finished batch leave together as well.
      if (this.queue.size === 1)
        void Promise.resolve().then(() => process.nextTick(() => this.flush()));
    });
  }

  private flush(): void {
    const queued = [...this.queue.values()];
    this.queue.clear();
    for (let i = 0; i < queued.length; i += MANAGED_MESSAGE_READ_BATCH_SIZE)
      void this.send(queued.slice(i, i + MANAGED_MESSAGE_READ_BATCH_SIZE));
  }

  private async send(reads: readonly QueuedRead[]): Promise<void> {
    if (reads.length > 1 && !this.unsupported) {
      try {
        const bodies = await this.reader.readMessageBatch(
          reads.map(({ ref }) => ref),
        );
        if (bodies !== undefined) {
          reads.forEach(({ resolve }, index) => resolve(bodies[index]!));
          return;
        }
        this.unsupported = true;
      } catch (error) {
        if (!isResourceFailure(error)) {
          reads.forEach(({ reject }) => reject(error));
          return;
        }
      }
    }
    for (const { ref, resolve, reject } of reads)
      this.reader.readResource(ref).then(resolve, reject);
  }
}
