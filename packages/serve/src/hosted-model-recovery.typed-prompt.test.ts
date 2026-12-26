/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type { Part } from '@google/genai';
import { markTypedPrompt } from '@qwen-code/qwen-code-core/utils/typed-prompt.js';
import { HostedMessageIndex } from './hosted-model-recovery.js';

const attachment: Part = {
  inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' },
};

/** The IDs `live` is saved as when the ledger holds one message of `saved`. */
function idsOf(live: Part[], saved: Part[]) {
  const index = new HostedMessageIndex([
    { uuid: 'prompt', message: { role: 'user', parts: saved } } as never,
  ]);
  return index.messageIds({ role: 'user', parts: live });
}

// The live history marks the running Turn's prompt; the ledger saves it
// without the mark (#9455).
describe('a marked prompt in a saved model request', () => {
  it('is saved as the ID of its message', () => {
    const saved = [{ text: 'fix the parser' }, attachment];
    const live = [markTypedPrompt({ text: 'fix the parser' }), attachment];
    expect(idsOf(live, saved)).toEqual(['prompt']);
  });

  it('is saved in full when anything but the mark differs', () => {
    const marked = markTypedPrompt({ text: 'fix the parser' });
    const saved = [{ text: 'fix the parser' }];
    expect(idsOf([marked, attachment], saved)).toBeUndefined();
    expect(
      idsOf(
        [{ ...marked, partMetadata: { ...marked.partMetadata, other: true } }],
        saved,
      ),
    ).toBeUndefined();
  });
});
