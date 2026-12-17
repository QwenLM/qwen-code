import type { DaemonEvent, DaemonUiEvent } from '@qwen-code/sdk/daemon';

// The SDK emits a command and its user-text echo together, including in
// replacement transcripts. A regular prompt can also start with "$ ".
function markShellEcho(
  event: DaemonUiEvent,
  index: number,
  events: readonly DaemonUiEvent[],
): DaemonUiEvent {
  if (event.type === 'session.rewound' && event.replay) {
    return { ...event, replay: event.replay.map(markShellEcho) };
  }
  if (
    event.type === 'user.text.delta' &&
    events[index - 1]?.type === 'user.shell.command'
  ) {
    return {
      ...event,
      meta: { ...event.meta, source: 'user-shell', qwenDiscreteMessage: true },
    };
  }
  return event;
}

export function markShellEchoes(
  source: DaemonEvent,
  events: DaemonUiEvent[],
): DaemonUiEvent[] {
  return source.type === 'user_shell_command' ||
    source.type === 'session_rewound'
    ? events.map(markShellEcho)
    : events;
}
