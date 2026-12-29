/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Reply-loop counts per peer address. A human turn resets all counts. */

/** Sends to one peer allowed between two human messages. */
export const MAX_PEER_SENDS_WITHOUT_HUMAN = 3;

const sendsSinceHuman = new Map<string, number>();

/** A human message reached the model: every peer's count starts over. */
export function noteHumanTurn(): void {
  sendsSinceHuman.clear();
}

/** The user @-mentioned this peer and the mention resolved to it. */

/** A message from this peer was delivered to the model. */

/** Whether another send to `address` stays within the reply-loop limit. */
export function peerSendAllowed(address: string): boolean {
  return (sendsSinceHuman.get(address) ?? 0) < MAX_PEER_SENDS_WITHOUT_HUMAN;
}

/** Counts a send that went out. Failed sends do not count. */
export function notePeerSend(address: string): void {
  sendsSinceHuman.set(address, (sendsSinceHuman.get(address) ?? 0) + 1);
}

/**
 * Why a send to `address` is happening.
 *
 * `peer-reply` wins over `user-mention`: once the peer has written to us, an
 * answer is the expected traffic whoever introduced it.
 */

export function _resetOutboundTrackingForTest(): void {
  sendsSinceHuman.clear();
}
