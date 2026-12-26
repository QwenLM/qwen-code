// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebShellComposerTag } from '../../customization';
import type { EditorHandle } from '../../hooks/useComposerCore';
import {
  mountComposerHarness,
  restoreComposerPointerDevice,
  unmountComposerMount,
} from '../../test/composerHarness';
import { expandPromptWithReplyQuotes } from '../../utils/reply-quote';
import { replyQuote } from '../../test/replyQuoteHelper';
import { useRestorePendingDraft } from './managed-pending-restore';
import type { PendingPrompt } from './managed-pending-prompt';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const tagOf = (name: string): WebShellComposerTag => ({
  id: `file:@${name}`,
  kind: 'file',
  value: name,
  serialized: `@${name}`,
});

function PendingHost({
  pending,
  composerRef,
  children,
}: {
  pending?: PendingPrompt;
  composerRef: { current: EditorHandle | null };
  children: ReactNode;
}) {
  const [, setText] = useState('');
  useRestorePendingDraft(pending, true, composerRef, setText);
  return <>{children}</>;
}

describe('managed pending restore with the real composer', () => {
  afterEach(() => {
    unmountComposerMount();
    restoreComposerPointerDevice();
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    'restores an exact pending snapshot and clears it before the next send (touch=%s)',
    async (touch) => {
      const composerRef = { current: null as EditorHandle | null };
      const onSubmit = vi.fn(() => true);
      const staleQuote = replyQuote('q-stale', 'Stale quote');
      const pendingQuote = replyQuote('q-pending', 'Pending quote');
      const staleTag = tagOf('stale.txt');
      const pendingTag = tagOf('queue.txt');
      const host = (children: ReactNode, pending?: PendingPrompt) => (
        <PendingHost pending={pending} composerRef={composerRef}>
          {children}
        </PendingHost>
      );
      const mount = await mountComposerHarness({
        coarse: touch,
        sessionId: 'sess-real-pending',
        onSubmit,
        onComposer: (composer) => {
          composerRef.current = composer.handle;
        },
        wrap: (children) => host(children),
      });
      const handle = composerRef.current!;
      act(() => {
        handle.setText('STALE');
        handle.addTags([staleTag]);
        handle.restoreReplyQuotes?.([staleQuote]);
        handle.restoreFiles([
          { name: 'stale.txt', media_type: 'text/plain', text: 's', size: 1 },
        ]);
      });
      const pending: PendingPrompt = {
        idempotencyKey: 'pending-real',
        text: expandPromptWithReplyQuotes([pendingQuote], 'Explain '),
        draftText: 'Explain ',
        draftQuotes: [pendingQuote],
        draftTags: [pendingTag],
        draftDirectFileCount: 1,
        input: [
          {
            type: 'input_file',
            name: 'q.txt',
            mime_type: 'text/plain',
            text: 'q',
          },
        ],
      };
      await act(async () =>
        mount.render({}, (children) => host(children, pending)),
      );
      expect(handle.getText()).toBe('Explain ');
      expect(handle.getReplyQuotes?.()).toEqual([pendingQuote]);
      expect(handle.getTags?.().map((tag) => tag.id)).toEqual([pendingTag.id]);
      expect(handle.getFiles?.().map((file) => file.name)).toEqual(['q.txt']);
      act(() => {
        handle.clear();
        handle.clearAttachments?.();
      });
      act(() => {
        handle.setText('NEXT');
        handle.submit();
      });
      const [nextText, images, files] = onSubmit.mock.calls.at(-1)!;
      expect(nextText).toBe('NEXT');
      expect(images).toBeUndefined();
      expect(files).toBeUndefined();
    },
  );
});
