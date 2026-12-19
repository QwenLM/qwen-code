/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { expect, vi } from 'vitest';
import type {
  UseComposerCoreOptions,
  UseComposerCoreReturn,
} from './useComposerCore';

type Mount = (
  options: Partial<
    Pick<
      UseComposerCoreOptions,
      | 'commands'
      | 'followupState'
      | 'onDismissFollowup'
      | 'hasFollowupGroup'
      | 'attachmentsEnabled'
    >
  >,
) => Promise<unknown>;

export async function checkDraftEscape(
  mount: Mount,
  latest: () => UseComposerCoreReturn,
  pressEscape: () => void,
) {
  const onDismissFollowup = vi.fn();
  await mount({
    followupState: { isVisible: true, shownAt: 0, suggestion: 'Run tests' },
    hasFollowupGroup: true,
    onDismissFollowup,
    attachmentsEnabled: true,
  });
  act(() => latest().setText('my draft'));
  act(() => latest().addTags([{ id: 'orders', value: 'orders' }]));
  expect(latest().hasAttachments).toBe(true);
  pressEscape();
  expect(onDismissFollowup).toHaveBeenCalledOnce();
  expect(latest().getText()).toBe('my draft');
  expect(latest().composerTags.map((tag) => tag.id)).toEqual(['orders']);
  expect(latest().hasAttachments).toBe(true);
}

export async function checkMenuEscape(
  mount: Mount,
  latest: () => UseComposerCoreReturn,
  editor:
    | { pressEscape: () => void }
    | { textarea: () => HTMLTextAreaElement; typeText: (text: string) => void },
) {
  const mobile = 'textarea' in editor;
  const onDismissFollowup = vi.fn();
  await mount({
    commands: [{ name: 'review', description: 'Review', source: 'skill' }],
    followupState: {
      isVisible: mobile,
      shownAt: 0,
      suggestion: mobile ? 'continue' : null,
    },
    hasFollowupGroup: true,
    onDismissFollowup,
  });
  if (mobile) editor.typeText('/rev');
  else act(() => latest().insertText('/rev'));
  expect(latest().slashMenu).not.toBeNull();
  const pressEscape = mobile
    ? () =>
        act(() => {
          editor.textarea().dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Escape',
              code: 'Escape',
              bubbles: true,
              cancelable: true,
            }),
          );
        })
    : editor.pressEscape;
  pressEscape();
  expect(latest().slashMenu).toBeNull();
  expect(onDismissFollowup).not.toHaveBeenCalled();
  if (mobile) expect(latest().mobileComposer!.value).toBe('/rev');
  pressEscape();
  expect(onDismissFollowup).toHaveBeenCalledOnce();
  if (mobile) expect(latest().mobileComposer!.value).toBe('/rev');
}
