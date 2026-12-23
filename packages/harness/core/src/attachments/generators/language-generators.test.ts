/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Message } from '../../protocol/transcript/message.js';
import { createAttachmentMessage } from '../factory.js';
import {
  getLanguageAttachments,
  getPostCompactLanguageAttachments,
} from './language-generators.js';

function assistant(type: 'text' | 'thinking' | 'tool_use'): Message {
  return { type: 'assistant', message: { content: [{ type }] } } as Message;
}

describe('reply language attachments', () => {
  it('reads the configured preference and skips an unset preference', () => {
    expect(
      getLanguageAttachments({ getLanguage: () => undefined }, []),
    ).toEqual([]);
    expect(
      getLanguageAttachments({ getLanguage: () => 'French' }, [])[0]?.language,
    ).toBe('French');
  });

  it('refreshes after ten assistant messages with content, including tool calls', () => {
    const config = { getLanguage: () => 'French' };
    const reminder = createAttachmentMessage(
      getLanguageAttachments(config, [])[0]!,
    );
    const nine = [
      reminder,
      ...Array.from({ length: 9 }, () => assistant('text')),
    ];
    expect(getLanguageAttachments(config, nine)).toEqual([]);
    expect(
      getLanguageAttachments(config, [...nine, assistant('thinking')]),
    ).toEqual([]);
    expect(
      getLanguageAttachments(config, [...nine, assistant('tool_use')])[0]
        ?.language,
    ).toBe('French');
  });

  it('supersedes the last language and clears it once in history', () => {
    let language: string | undefined = 'Chinese';
    const config = { getLanguage: () => language };
    const first = createAttachmentMessage(
      getLanguageAttachments(config, [])[0]!,
    );
    language = 'French';
    const next = getLanguageAttachments(config, [first])[0]!;
    expect(next).toMatchObject({ language: 'French', supersedesPrevious: true });
    language = undefined;
    const history = [first, createAttachmentMessage(next)];
    const clear = getLanguageAttachments(config, history)[0]!;
    expect(clear.toTranscript()).toEqual({ type: 'language' });
    expect(
      getLanguageAttachments(config, [
        ...history,
        createAttachmentMessage(clear),
      ]),
    ).toEqual([]);
    expect(getLanguageAttachments(config, [])).toEqual([]);
  });

  it('replays the latest historical reminder, including a cleared preference', () => {
    let language: string | undefined = 'Chinese';
    const config = { getLanguage: () => language };
    expect(getPostCompactLanguageAttachments([])).toEqual([]);
    const first = createAttachmentMessage(
      getLanguageAttachments(config, [])[0]!,
    );
    language = 'French';
    const changed = createAttachmentMessage(
      getLanguageAttachments(config, [first])[0]!,
    );
    const history = [first, changed];
    expect(
      getPostCompactLanguageAttachments(history)[0]?.toTranscript(),
    ).toEqual(changed.attachment);

    language = undefined;
    const cleared = createAttachmentMessage(
      getLanguageAttachments(config, history)[0]!,
    );
    expect(
      getPostCompactLanguageAttachments([...history, cleared])[0]?.toTranscript(),
    ).toEqual({ type: 'language' });
  });
});
