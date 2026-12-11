import { describe, expect, it } from 'vitest';
import {
  findDaemonRewindUserBlock,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { rewindPromptIdForMessage, rewindableUserBlockIds } from './userBlocks';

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

describe('rewindableUserBlockIds', () => {
  const mixed = [
    user('a', 'daemon-A'),
    { id: 'reply', kind: 'assistant', text: 'r' } as DaemonTranscriptBlock,
    user('dup-1', 'daemon-D'),
    user('dup-2', 'daemon-D'),
    user('owner', 'daemon-O'),
    user('injected', 'daemon-O', { source: 'mid_turn_message_injected' }),
    user('notice', 'daemon-N', { source: 'background_notification' }),
    user('sent', 'daemon-S', {
      qwenAgentMessage: {
        kind: 'agent_message',
        sentTo: { sessionId: 'other', workspaceCwd: '/other' },
      },
    }),
    user('empty-identity', ''),
    {
      id: 'tool',
      kind: 'tool_call',
      promptId: 'daemon-A',
    } as unknown as DaemonTranscriptBlock,
    user('no-identity'),
  ];

  it('collects exactly the rows that resolve to themselves', () => {
    expect([...rewindableUserBlockIds(mixed)].sort()).toEqual(['a', 'owner']);
  });

  it('agrees with findDaemonRewindUserBlock for every row', () => {
    const rewindable = rewindableUserBlockIds(mixed);
    for (const block of mixed) {
      const resolves =
        !!block.promptId &&
        findDaemonRewindUserBlock(mixed, block.promptId)?.id === block.id;
      expect(rewindable.has(block.id)).toBe(resolves);
    }
  });
});
