/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ClientSideConnection } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { withTimeout } from '../utils/with-timeout.js';

const RECOVERED_SHELL_ACK_TIMEOUT_MS = 1000;
const restoreAckConnections = new WeakMap<object, ClientSideConnection>();

interface AckEntry {
  connection: ClientSideConnection;
  sessionId: string;
  resumeFromZero?: boolean;
}

async function sendRecoveredShellAck(
  connection: ClientSideConnection,
  sessionId: string,
): Promise<void> {
  try {
    await withTimeout(
      connection.extMethod(
        SERVE_CONTROL_EXT_METHODS.sessionRecoveredShellsDelivered,
        { sessionId },
      ),
      RECOVERED_SHELL_ACK_TIMEOUT_MS,
      'recovered shell report ack',
    );
  } catch {
    // Keep reports unacknowledged so a later restore can deliver them again.
  }
}

export async function ackShells(
  entry: AckEntry,
  connection: ClientSideConnection | undefined,
  action: 'load' | 'resume',
): Promise<void> {
  if (!connection) return;
  if (action === 'resume') {
    restoreAckConnections.set(entry, connection);
    return;
  }
  await sendRecoveredShellAck(connection, entry.sessionId);
}

export function ackShellsOnSubscribe(
  entry: AckEntry,
  options?: { lastEventId?: number },
): void {
  if (options?.lastEventId !== 0 || entry.resumeFromZero !== true) return;
  entry.resumeFromZero = false;
  const connection = restoreAckConnections.get(entry) ?? entry.connection;
  restoreAckConnections.delete(entry);
  void sendRecoveredShellAck(connection, entry.sessionId);
}
