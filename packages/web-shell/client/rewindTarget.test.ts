import { describe, expect, it } from 'vitest';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { rewindPromptIdForMessage } from './rewindTarget';

const user = (id: string, promptId?: string, meta?: object) =>
  ({ id, kind: 'user', text: id, promptId, meta }) as DaemonTranscriptBlock;

describe('rewindPromptIdForMessage', () => {
  it('returns the identity of a user row that resolves to itself', () => {
    const blocks = [user('a', 'daemon-A'), user('b', 'daemon-B')];
    expect(rewindPromptIdForMessage(blocks, 'b')).toBe('daemon-B');
  });

  it('rejects a row without an identity or not in the transcript', () => {
    const blocks = [user('a')];
    expect(rewindPromptIdForMessage(blocks, 'a')).toBeUndefined();
    expect(rewindPromptIdForMessage(blocks, 'missing')).toBeUndefined();
  });

  it('rejects rows whose identity is shared by two ordinary user rows', () => {
    const blocks = [user('a', 'daemon-A'), user('b', 'daemon-A')];
    expect(rewindPromptIdForMessage(blocks, 'a')).toBeUndefined();
    expect(rewindPromptIdForMessage(blocks, 'b')).toBeUndefined();
  });

  it('keeps the owner and rejects an injected row that shares its identity', () => {
    const blocks = [
      user('owner', 'daemon-A'),
      user('injected', 'daemon-A', { source: 'mid_turn_message_injected' }),
    ];
    expect(rewindPromptIdForMessage(blocks, 'owner')).toBe('daemon-A');
    expect(rewindPromptIdForMessage(blocks, 'injected')).toBeUndefined();
  });
});
