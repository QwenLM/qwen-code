/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import {
  collectAttachmentAndToolDeps,
  createAttachmentActivityTracker,
  EMPTY_REFS,
  sameReferenceList,
} from './transcript-attachment-activity';

function userBlock(
  id: string,
  extra?: Partial<Extract<DaemonTranscriptBlock, { kind: 'user' }>>,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'user',
    text: id,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function assistantBlock(
  id: string,
  text: string,
  extra?: Partial<Extract<DaemonTranscriptBlock, { kind: 'assistant' }>>,
): DaemonTranscriptBlock {
  return {
    id,
    kind: 'assistant',
    text,
    clientReceivedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

describe('transcript attachment and tool dependency collection', () => {
  it('keeps plain assistant and user text out of both dependency lists', () => {
    const deps = collectAttachmentAndToolDeps([
      userBlock('u1'),
      assistantBlock('a1', 'hello'),
    ]);
    expect(deps.toolDeps).toBe(EMPTY_REFS);
    expect(deps.attachmentDeps).toBe(EMPTY_REFS);
  });

  it('tracks assistant blocks that render as system notices', () => {
    const notice = assistantBlock('a1', 'notice', {
      meta: { source: 'vision_bridge_notice' },
    });
    expect(collectAttachmentAndToolDeps([notice]).toolDeps).toEqual([notice]);
  });

  it('tracks reported-artifact identity by block id and meta reference', () => {
    const meta = {
      source: 'slash_command',
      sessionArtifacts: [
        {
          title: 'report.html',
          workspacePath: 'out/report.html',
          kind: 'html',
          storage: 'workspace',
        },
      ],
    } as Extract<DaemonTranscriptBlock, { kind: 'assistant' }>['meta'];
    const first = assistantBlock('a1', 'v1', { meta });
    const second = assistantBlock('a1', 'v1 longer', { meta });
    expect(collectAttachmentAndToolDeps([first]).toolDeps).toEqual([
      'a1',
      meta,
    ]);
    expect(collectAttachmentAndToolDeps([second]).toolDeps).toEqual([
      'a1',
      meta,
    ]);
  });

  it('tracks automatic-trigger user blocks as tool dependencies', () => {
    const cron = userBlock('u-cron', { meta: { source: 'cron' } });
    const loop = userBlock('u-loop', { meta: { source: 'loop' } });
    expect(collectAttachmentAndToolDeps([cron, loop]).toolDeps).toEqual([
      cron,
      loop,
    ]);
  });

  it('tracks user attachments without promoting plain user text', () => {
    const withImage = userBlock('u-img', {
      images: [{ data: 'data:image/png;base64,AA==', mimeType: 'image/png' }],
    });
    const plain = userBlock('u-plain');
    const deps = collectAttachmentAndToolDeps([withImage, plain]);
    expect(deps.attachmentDeps).toEqual([withImage]);
    expect(deps.toolDeps).toBe(EMPTY_REFS);
  });

  it('returns no key for empty dependencies and bumps only on reference changes', () => {
    const tracker = createAttachmentActivityTracker();
    const first: unknown[] = [{ id: 'u1' }];
    const sameElementsNewList: unknown[] = [first[0]];
    const changed: unknown[] = [{ id: 'u2' }];
    expect(tracker(EMPTY_REFS)).toBe('');
    expect(tracker(first)).toBe('1');
    expect(tracker(first)).toBe('1');
    expect(tracker(sameElementsNewList)).toBe('1');
    expect(tracker(changed)).toBe('2');
    expect(tracker(EMPTY_REFS)).toBe('');
    expect(tracker(first)).toBe('4');
  });

  it('compares reference lists by length and element identity', () => {
    const item = { id: 'u1' };
    expect(sameReferenceList(EMPTY_REFS, [])).toBe(true);
    expect(sameReferenceList([item], [item])).toBe(true);
    expect(sameReferenceList([item], [{ id: 'u1' }])).toBe(false);
    expect(sameReferenceList([item], [])).toBe(false);
  });
});
