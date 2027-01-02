/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Content } from '@google/genai';
import {
  SessionAttachmentStore,
  type SessionAttachmentReference,
} from '@qwen-code/acp-bridge/sessionAttachments';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  collectMicrocompactionEdits,
  microcompactHistory,
} from '@qwen-code/qwen-code-core/services/microcompaction/microcompact.js';
import { buildSessionHistoryFromConversation } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { historyAttachmentRoots } from '../../runtime/session-attachments-root.js';
import { restoreSessionImages } from './restore-session-images.js';

const pngA =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNIYWEHAAE/AHAPZg/CAAAAAElFTkSuQmCC';
const pngB =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4wcIOAAJrANSsf/3TAAAAAElFTkSuQmCC';
const context = 'User attachment stored on the daemon host.';
const sessionId = '550e8400-e29b-41d4-a716-446655440000';
let dir: string;
let config: Config;
let first: SessionAttachmentReference;
let second: SessionAttachmentReference;

function upload(name: string, bytes: string, owner = sessionId) {
  const { root } = historyAttachmentRoots(config).primary;
  const store = new SessionAttachmentStore(root, owner);
  return store.putAttachment(Buffer.from(bytes, 'base64'), 'image/png', name);
}

beforeEach(async () => {
  vi.stubEnv('QWEN_SERVE_SESSION_ATTACHMENTS_ROOT', undefined);
  vi.stubEnv('QWEN_IMAGE_PAYLOAD_THRESHOLD', undefined);
  vi.stubEnv('QWEN_COMPACT_MAX_RECENT_IMAGES', undefined);
  vi.stubEnv('QWEN_CODE_MAX_INLINE_MEDIA_BYTES', undefined);
  dir = await mkdtemp(join(tmpdir(), 'restore-session-images-'));
  config = {
    getSessionId: () => sessionId,
    getTargetDir: () => dir,
    storage: { getRuntimeBaseDir: () => dir, getProjectRoot: () => dir },
    getChatCompression: () => undefined,
  } as unknown as Config;
  first = await upload('a.png', pngA);
  second = await upload('b.png', pngB);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function record(uuid: string) {
  return {
    uuid,
    parentUuid: null,
    timestamp: '2026-12-30T00:00:00Z',
    cwd: dir,
    version: 'test',
    sessionId: config.getSessionId(),
  };
}

function prompt(
  id: string,
  ...attachmentReferences: SessionAttachmentReference[]
): ChatRecord {
  return {
    ...record(id),
    promptId: id,
    type: 'user',
    message: { role: 'user', parts: [{ text: id }] },
    systemPayload: { displayText: id, hookContext: '', attachmentReferences },
  };
}

async function restore(...messages: ChatRecord[]) {
  const { apiHistory } = buildSessionHistoryFromConversation({ messages });
  await restoreSessionImages(config, apiHistory, sessionId);
  return apiHistory;
}

function images(content: Content) {
  return content.parts?.flatMap((p) => p.inlineData?.data ?? []);
}

function texts(content: Content) {
  return content.parts?.flatMap((p) => p.text ?? []) ?? [];
}

it('restores images and host paths once, in upload order within each turn', async () => {
  const history = await restore(
    prompt('compare', second, first),
    prompt('repeat', first),
  );
  await restoreSessionImages(config, history, sessionId);
  expect(history.map(images)).toEqual([[pngB, pngA], [pngA]]);
  expect(texts(history[0])).toEqual([
    expect.stringContaining('b.png'),
    expect.stringContaining('a.png'),
    'compare',
  ]);
  expect(texts(history[1])[0]).toContain(context);
});

it('keeps reading the bound workspace after session/cd', async () => {
  vi.spyOn(config, 'getTargetDir').mockReturnValue(join(dir, 'worktree'));
  const [content] = await restore(prompt('compare', first));
  expect(images(content)).toEqual([pngA]);
});

it('prefers the transport store after /clear rotates the recording ID', async () => {
  const rotated = '550e8400-e29b-41d4-a716-446655440001';
  vi.spyOn(config, 'getSessionId').mockReturnValue(rotated);
  await upload('a.png', pngB, rotated);
  const fallback = await upload('fallback.png', pngB, rotated);
  const [content] = await restore(prompt('compare', first, fallback));
  expect(images(content)).toEqual([pngA, pngB]);
});

it('finds uploads under the normalized ID of an uppercase transcript', async () => {
  vi.spyOn(config, 'getSessionId').mockReturnValue(sessionId.toUpperCase());
  const [content] = await restore(prompt('compare', first));
  expect(images(content)).toEqual([pngA]);
});

it('keeps both neighbors when an attachment is gone', async () => {
  const [content] = await restore(
    prompt('compare', first, { ...first, attachmentId: 'gone.png' }, second),
  );
  expect(images(content)).toEqual([pngA, pngB]);
  expect(texts(content)).toContainEqual(expect.stringContaining('not visible'));
});

it('rejects references outside the session and mismatched size or MIME', async () => {
  const foreign = await upload('private.png', pngA, 'other');
  const [content] = await restore(
    prompt(
      'check',
      foreign,
      { ...foreign, attachmentId: '../session-other/private.png' },
      { ...first, size: first.size + 1 },
      { ...second, mimeType: 'image/jpeg' },
    ),
  );
  expect(images(content)).toEqual([]);
  expect(texts(content).join(' ')).not.toContain('private.png');
});

it.skipIf(process.platform === 'win32')(
  'refuses a symlink to an image outside the session',
  async () => {
    await upload('private.png', pngA, 'other');
    const { root } = historyAttachmentRoots(config).primary;
    await symlink(
      join(root, 'session-other', 'private.png'),
      join(root, `session-${sessionId}`, 'link.png'),
    );
    const [content] = await restore(
      prompt('check', { ...first, attachmentId: 'link.png' }),
    );
    expect(images(content)).toEqual([]);
    expect(texts(content)).toContainEqual(
      expect.stringContaining('not visible'),
    );
  },
);

it('does not duplicate inline images already in the record', async () => {
  const entry = prompt('inline', first);
  entry.message?.parts?.unshift({
    inlineData: { mimeType: 'image/png', data: pngA },
  });
  const [content] = await restore(entry);
  expect(images(content)).toEqual([pngA]);
  expect(texts(content)).toEqual(['inline']);
});

it('inserts queued attachments at their own position in a merged user turn', async () => {
  const history = await restore(prompt('original', first), {
    ...prompt('queued', second),
    subtype: 'mid_turn_user_message',
  });
  expect(history).toHaveLength(1);
  const parts = history[0].parts?.flatMap((p) =>
    p.inlineData
      ? [p.inlineData.data]
      : p.text?.startsWith(context)
        ? []
        : [p.text],
  );
  expect(parts).toEqual([pngA, 'original', pngB, 'queued']);
});

it('reads pre-migration and new uploads from their respective roots', async () => {
  vi.stubEnv('QWEN_SERVE_SESSION_ATTACHMENTS_ROOT', join(dir, 'uploads'));
  const next = await upload('new.png', pngB);
  const [content] = await restore(prompt('compare', first, next));
  expect(images(content)).toEqual([pngA, pngB]);
});

it('respects the per-file inline limit', async () => {
  vi.stubEnv('QWEN_CODE_MAX_INLINE_MEDIA_BYTES', String(first.size - 1));
  const [content] = await restore(prompt('large', first));
  expect(images(content)).toEqual([]);
  expect(texts(content)).toContainEqual(expect.stringContaining('not visible'));
});

it('honors the recent image budget across prompts', async () => {
  vi.stubEnv('QWEN_IMAGE_PAYLOAD_THRESHOLD', '2');
  vi.stubEnv('QWEN_COMPACT_MAX_RECENT_IMAGES', '1');
  const history = await restore(
    prompt('older', first),
    prompt('newer', second),
  );
  expect(history.map(images)).toEqual([[], [pngB]]);
  expect(texts(history[0])).toContainEqual(
    expect.stringContaining('not visible'),
  );
});

it('keeps the compression checkpoint and discards earlier attachments', async () => {
  const history = await restore(
    prompt('old', first),
    {
      ...record('compression'),
      type: 'system',
      subtype: 'chat_compression',
      systemPayload: {
        compressedHistory: [{ role: 'user', parts: [{ text: 'summary' }] }],
        info: {
          originalTokenCount: 100,
          newTokenCount: 20,
          compressionStatus: CompressionStatus.COMPRESSED,
        },
      },
    },
    prompt('new', second),
  );
  expect(history.map(images)).toEqual([[], [pngB]]);
  expect(texts(history[0])).toEqual(['summary']);
});

it('replays a cleared image without clearing a later upload of the same bytes', async () => {
  vi.stubEnv('QWEN_MC_KEEP_RECENT', '1');
  const original = prompt('compare', first, second);
  const before = await restore(original);
  const { history: after } = microcompactHistory(
    before,
    null,
    {},
    { force: true },
  );
  const edits = collectMicrocompactionEdits(before, after);
  expect(edits.map((e) => e.kind)).toEqual(['media']);
  const history = await restore(
    original,
    {
      ...record('clear'),
      type: 'system',
      subtype: 'microcompaction',
      systemPayload: { edits },
    },
    prompt('again', first),
  );
  expect(history.map(images)).toEqual([[pngB], [pngA]]);
  expect(texts(history[0])).toContainEqual(
    expect.stringContaining('not visible'),
  );
});

it('applies media clear occurrences before dropping older images for the request limit', async () => {
  vi.stubEnv('QWEN_MC_KEEP_RECENT', '1');
  const original = prompt('compare', first, await upload('copy.png', pngA));
  const before = await restore(original);
  const { history: after } = microcompactHistory(
    before,
    null,
    {},
    { force: true },
  );
  const edits = collectMicrocompactionEdits(before, after);
  expect(edits.map((edit) => edit.occurrence)).toEqual([0]);
  vi.stubEnv('QWEN_IMAGE_PAYLOAD_THRESHOLD', '2');
  vi.stubEnv('QWEN_COMPACT_MAX_RECENT_IMAGES', '1');
  const [content] = await restore(original, {
    ...record('clear'),
    type: 'system',
    subtype: 'microcompaction',
    systemPayload: { edits },
  });
  expect(images(content)).toEqual([pngA]);
});

it('keeps an earlier media clear when the latest prompt is rejected', async () => {
  vi.stubEnv('QWEN_MC_KEEP_RECENT', '1');
  const older = prompt('older', first);
  const rejected = prompt('rejected', second);
  const before = await restore(older, rejected);
  const { history: after } = microcompactHistory(
    before,
    null,
    {},
    { force: true },
  );
  const edits = collectMicrocompactionEdits(before, after);
  expect(edits.map((edit) => edit.kind)).toEqual(['media']);
  const history = await restore(
    older,
    rejected,
    {
      ...record('clear'),
      type: 'system',
      subtype: 'microcompaction',
      systemPayload: { edits },
    },
    {
      ...record('reject'),
      type: 'system',
      subtype: 'input_rejected',
      promptId: 'rejected',
    },
  );
  expect(history.map(images)).toEqual([[]]);
  expect(texts(history[0]).at(-1)).toBe('older');
});
