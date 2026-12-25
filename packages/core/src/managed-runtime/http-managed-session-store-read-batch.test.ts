/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ResourceReadBatcher } from './http-managed-session-store-read-batch.js';
import { ManagedSessionStoreHttpError } from './http-managed-session-store-wire.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

function ref(
  resourceId: string,
  overrides: Partial<ManagedSessionDurableRef> = {},
): ManagedSessionDurableRef {
  return {
    resourceId,
    kind: 'managed-input',
    schemaVersion: 1,
    byteLength: 8,
    digest: 'a'.repeat(64),
    ...overrides,
  };
}

function setup(
  batch?: (
    refs: readonly ManagedSessionDurableRef[],
  ) => Promise<Buffer[] | undefined>,
) {
  const bytes = ({ resourceId }: ManagedSessionDurableRef) =>
    Buffer.from(resourceId);
  const reader = {
    readResource: vi.fn(async (item: ManagedSessionDurableRef) => bytes(item)),
    readMessageBatch: vi.fn(
      batch ??
        (async (refs: readonly ManagedSessionDurableRef[]) => refs.map(bytes)),
    ),
  };
  return {
    batcher: new ResourceReadBatcher(reader),
    reader,
    singles: () => reader.readResource.mock.calls.map(([r]) => r.resourceId),
    batches: () =>
      reader.readMessageBatch.mock.calls.map(([refs]) =>
        refs.map((r) => r.resourceId),
      ),
  };
}

const ids = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

describe('ResourceReadBatcher', () => {
  it('sends reads issued together, and the reads that follow them, as batches', async () => {
    const { batcher, singles, batches } = setup();
    const follow = async (id: string, hops: number) => {
      const first = await batcher.read(ref(id));
      for (let hop = 0; hop < hops; hop++) await Promise.resolve();
      return [first, await batcher.read(ref(`next-${id}`))].map(String);
    };

    await expect(
      Promise.all(ids('r', 3).map((id, index) => follow(id, index * 5))),
    ).resolves.toEqual(ids('r', 3).map((id) => [id, `next-${id}`]));

    expect(batches()).toEqual([
      ids('r', 3),
      ids('r', 3).map((id) => `next-${id}`),
    ]);
    expect(singles()).toEqual([]);
  });

  it('splits at 32 resources and sends a read left alone on its own', async () => {
    const { batcher, singles, batches } = setup();
    await Promise.all(ids('r', 33).map((id) => batcher.read(ref(id))));
    expect(batches()).toEqual([ids('r', 32)]);
    expect(singles()).toEqual(['r-32']);
  });

  it('reads large resources, tool outcomes and a repeated ID on their own', async () => {
    const { batcher, singles, batches } = setup();
    await Promise.all([
      batcher.read(ref('a')),
      batcher.read(ref('b')),
      batcher.read(ref('large', { byteLength: 64 * 1024 + 1 })),
      batcher.read(ref('outcome', { kind: 'managed-tool-outcome' })),
      batcher.read(ref('a', { byteLength: 9 })),
    ]);
    expect(batches()).toEqual([['a', 'b']]);
    expect(singles()).toEqual(['large', 'outcome', 'a']);
  });

  it('answers each read on its own when one resource fails the batch', async () => {
    const missing = new ManagedSessionStoreHttpError(
      404,
      'managed_session_resource_not_found',
      'missing',
    );
    const { batcher, reader, batches } = setup(async () => {
      throw missing;
    });
    reader.readResource.mockImplementation(async (item) => {
      if (item.resourceId === 'r-1') throw missing;
      return Buffer.from(item.resourceId);
    });
    const results = await Promise.allSettled(
      ids('r', 3).map((id) => batcher.read(ref(id))),
    );
    expect(results.map((result) => result.status)).toEqual([
      'fulfilled',
      'rejected',
      'fulfilled',
    ]);

    // The store still serves batches, so the next reads use one.
    await Promise.allSettled(ids('s', 2).map((id) => batcher.read(ref(id))));
    expect(batches()).toEqual([ids('r', 3), ids('s', 2)]);
  });

  it('stops asking a store that does not serve these batches', async () => {
    const { batcher, singles, batches } = setup(async () => undefined);
    for (const prefix of ['r', 's'])
      await Promise.all(ids(prefix, 2).map((id) => batcher.read(ref(id))));
    expect(batches()).toEqual([ids('r', 2)]);
    expect(singles()).toEqual([...ids('r', 2), ...ids('s', 2)]);
  });

  it('does not repeat reads the store refused as a whole', async () => {
    const refused = new ManagedSessionStoreHttpError(
      403,
      'writer_credential_invalid',
      'refused',
    );
    const { batcher, singles } = setup(async () => {
      throw refused;
    });
    const results = await Promise.allSettled(
      ids('r', 2).map((id) => batcher.read(ref(id))),
    );
    expect(results).toEqual([
      { status: 'rejected', reason: refused },
      { status: 'rejected', reason: refused },
    ]);
    expect(singles()).toEqual([]);
  });
});
