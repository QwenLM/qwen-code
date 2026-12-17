import { describe, expect, it } from 'vitest';
import { normalizeDaemonEvent } from '../../src/daemon/ui/index.js';

describe('daemon UI normalizer — sender origin', () => {
  it('carries a known sender origin and drops an unknown one', () => {
    const withOrigin = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'go' },
          _meta: {
            inputAnnotations: [
              {
                type: 'source',
                sessionId: 'caller',
                workspaceCwd: '/work/a',
                origin: 'user',
              },
            ],
          },
        },
      },
    });
    const [message] = withOrigin;
    if (message?.type !== 'user.text.delta')
      throw new Error('Missing user message');
    expect(message.meta?.sourceAnnotation).toMatchObject({ origin: 'user' });

    const unknownOrigin = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'go' },
          _meta: {
            inputAnnotations: [
              {
                type: 'source',
                sessionId: 'caller',
                workspaceCwd: '/work/a',
                origin: 'robot',
              },
            ],
          },
        },
      },
    });
    const [unknown] = unknownOrigin;
    if (unknown?.type !== 'user.text.delta')
      throw new Error('Missing user message');
    expect(unknown.meta?.sourceAnnotation).not.toHaveProperty('origin');
  });

  it('carries the agent sender origin', () => {
    const [message] = normalizeDaemonEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'go' },
          _meta: {
            inputAnnotations: [
              {
                type: 'source',
                sessionId: 'caller',
                workspaceCwd: '/work/a',
                origin: 'agent',
              },
            ],
          },
        },
      },
    });
    if (message?.type !== 'user.text.delta')
      throw new Error('Missing user message');
    expect(message.meta?.sourceAnnotation).toMatchObject({ origin: 'agent' });
  });
});
