/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { Activity } from '@microsoft/agents-activity';
import { acquireManagedChannelLock } from '@qwen-code/channel-base';
import { createTeamsAdapter, createTeamsIngress } from './ingress.js';
import type {
  ManagedTeamsAdapterDeps,
  TeamsMessenger,
} from './managed-msteams-adapter.js';
import type {
  TeamsCredentials,
  TeamsInboundEvent,
  TeamsIngress,
  TeamsTarget,
} from './types.js';

export function createManagedTeamsMessenger(
  credentials: TeamsCredentials,
): TeamsMessenger {
  const config: TeamsCredentials = { ...credentials };
  const adapter = createTeamsAdapter(config);
  return {
    async sendMessage(target: TeamsTarget, text: string): Promise<string> {
      let receiptId: string | undefined;
      await adapter.continueConversation(
        config.appId,
        structuredClone(target.reference),
        async (turn) => {
          const receipt = await turn.sendActivity(
            Activity.fromObject({
              type: 'message',
              text,
              textFormat: 'plain',
              replyToId: target.threadId,
            }),
          );
          receiptId = receipt?.id;
        },
      );
      if (!receiptId) {
        throw new Error('Microsoft Teams did not return a message receipt.');
      }
      return receiptId;
    },
  };
}

export function createManagedTeamsIngress(
  name: string,
  credentials: TeamsCredentials,
  acceptInbound: (event: TeamsInboundEvent) => Promise<void>,
): TeamsIngress {
  return createTeamsIngress(name, credentials, acceptInbound);
}

export function createManagedTeamsDeps(
  credentials?: TeamsCredentials,
): ManagedTeamsAdapterDeps {
  const resolve = (passed: TeamsCredentials): TeamsCredentials =>
    credentials ?? passed;
  return {
    createIngress: (name, passed, acceptInbound) =>
      createManagedTeamsIngress(name, resolve(passed), acceptInbound),
    createMessenger: (passed) => createManagedTeamsMessenger(resolve(passed)),
    lock: (directory, onCompromised) =>
      acquireManagedChannelLock(directory, onCompromised),
  };
}
