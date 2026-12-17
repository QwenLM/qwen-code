import { expect, it } from 'vitest';
import { normalizeDaemonEvent, type DaemonEvent } from '@qwen-code/sdk/daemon';
import { markShellEchoes } from './shell-echo';

const shell: DaemonEvent = {
  v: 1,
  type: 'user_shell_command',
  data: { command: 'pwd' },
};
const echo = expect.objectContaining({
  type: 'user.text.delta',
  text: '$ pwd',
  meta: expect.objectContaining({
    source: 'user-shell',
    qwenDiscreteMessage: true,
  }),
});

it('marks the live command echo', () => {
  expect(markShellEchoes(shell, normalizeDaemonEvent(shell))).toContainEqual(
    echo,
  );
});

it('marks only the command echo in a rewind with an identical user prompt', () => {
  const rewind: DaemonEvent = {
    v: 1,
    type: 'session_rewound',
    data: {
      sessionId: 's',
      promptId: 'p',
      targetTurnIndex: 1,
      filesChanged: [],
      filesFailed: [],
      replay: [
        shell,
        {
          v: 1,
          type: 'session_update',
          data: {
            update: {
              sessionUpdate: 'user_message_chunk',
              content: { type: 'text', text: '$ pwd' },
            },
          },
        },
      ],
    },
  };
  const [event] = markShellEchoes(rewind, normalizeDaemonEvent(rewind));
  const replay = event?.type === 'session.rewound' ? event.replay : undefined;
  expect(replay).toEqual([
    expect.objectContaining({ type: 'user.shell.command' }),
    echo,
    expect.objectContaining({ type: 'user.text.delta', text: '$ pwd' }),
  ]);
  expect(replay?.[2]).not.toEqual(echo);
});
