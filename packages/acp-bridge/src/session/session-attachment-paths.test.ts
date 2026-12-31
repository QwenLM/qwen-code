/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { expect, it } from 'vitest';
import {
  DAEMON_ATTACHMENT_CONTEXT_META_KEY,
  DAEMON_ATTACHMENT_PATH_META_KEY,
} from '../bridgeTypes.js';
import { SessionAttachmentStore } from './sessionAttachments.js';

it.each([
  ['notes.txt', 'text/plain', Buffer.from('body that must stay on disk')],
  ['report.pdf', 'application/pdf', Buffer.from([0, 255, 1])],
])(
  'resolves %s by path independently of inline references',
  async (name, mimeType, data) => {
    const store = new SessionAttachmentStore();
    try {
      const reference = await store.putAttachment(data, mimeType, name);
      const pathOnly = { ...reference, pathOnly: true as const };
      const memo = new Map<string, Promise<ContentBlock>>();
      const [inline] = await store.resolveContent([reference], memo);
      const [block] = await store.resolveContent([pathOnly], memo);
      expect(block).toEqual({
        type: 'resource',
        resource: { uri: `attachment:///${name}`, mimeType, text: '' },
        _meta: expect.any(Object),
      });
      const stored = block?._meta?.[DAEMON_ATTACHMENT_PATH_META_KEY];
      if (typeof stored !== 'string') throw new Error('Missing stored path');
      expect(block?._meta?.[DAEMON_ATTACHMENT_CONTEXT_META_KEY]).toContain(
        JSON.stringify(stored),
      );
      expect(await fs.readFile(stored)).toEqual(data);
      expect(inline).not.toEqual(block);
      await store.remove(name);
      await expect(store.resolveContent([pathOnly])).rejects.toThrow(
        'Unknown or unavailable',
      );
    } finally {
      await store.close();
    }
  },
);

it('keeps large files out of replays even without pathOnly', async () => {
  const store = new SessionAttachmentStore();
  try {
    const reference = await store.putAttachment(
      Buffer.alloc(8 * 1024 * 1024 + 1, 65),
      'text/plain',
      'large.txt',
    );
    const [block] = await store.resolveContent([reference]);
    expect(block).toMatchObject({
      type: 'resource',
      resource: { text: '' },
      _meta: {
        [DAEMON_ATTACHMENT_PATH_META_KEY]: expect.stringContaining('large.txt'),
      },
    });
    await expect(
      store.resolveContent([{ ...reference, size: 1 }]),
    ).rejects.toThrow('Unknown or unavailable');
  } finally {
    await store.close();
  }
});
