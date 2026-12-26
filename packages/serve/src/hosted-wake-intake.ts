/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import type {
  ManagedSessionEvent,
  ManagedSessionJsonValue,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import type { ManagedSessionEventOutline } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-event-log.js';

// H3 of #12827: which accepted inputs are still owed a consumer. An input
// is consumed exactly when some turn settles under its same turnId — the
// pending set is therefore derivable from the journal alone, any number of
// restarts later. See
// docs/design/2026-10-03-managed-shell-monitor-runtime.md.

export interface PendingSessionInput {
  readonly inputId: string;
  readonly turnId: string;
  readonly source: string;
  readonly sequence: number;
  /**
   * The earliest instant this input may start a turn (epoch ms), or null /
   * undefined for immediate delivery. The wake pump defers a not-yet-due
   * input rather than polling; see the self-paced loop wakeup design.
   */
  readonly notBefore: number | null;
}

/**
 * The accepted inputs the Session still owes a consumer, oldest first. A
 * turn settled under an accepted input's turnId consumes exactly that id;
 * nothing else does.
 */
export function unconsumedInputs<
  E extends ManagedSessionEvent | ManagedSessionEventOutline,
>(events: readonly E[]): Array<E & { kind: 'input.accepted' }> {
  const settled = new Set<unknown>();
  for (const event of events) {
    if (event.kind === 'turn.settled') settled.add(event.payload['turnId']);
  }
  return events.filter(
    (event): event is E & { kind: 'input.accepted' } =>
      event.kind === 'input.accepted' && !settled.has(event.payload['turnId']),
  );
}

/** The same inputs with what the wake pump needs to run one. */
export function pendingSessionInputs(
  events: ReadonlyArray<ManagedSessionEvent | ManagedSessionEventOutline>,
): PendingSessionInput[] {
  return unconsumedInputs(events).map((event) => {
    const notBefore = event.payload['notBefore'];
    return {
      inputId: event.payload['inputId'] as string,
      turnId: event.payload['turnId'] as string,
      source:
        typeof event.payload['source'] === 'string'
          ? (event.payload['source'] as string)
          : 'unknown',
      sequence: event.sequence,
      notBefore: typeof notBefore === 'number' ? notBefore : null,
    };
  });
}

/** The input's stored body, which the outline does not keep. */
export function pendingInputContentRef(
  authority: Pick<LocalManagedSessionAuthority, 'eventsInSequenceRange'>,
  { sequence }: PendingSessionInput,
): ManagedSessionJsonValue | undefined {
  return authority.eventsInSequenceRange(sequence, sequence)[0]?.payload[
    'contentRef'
  ];
}
