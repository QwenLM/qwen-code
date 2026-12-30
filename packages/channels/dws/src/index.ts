/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelPlugin } from '@qwen-code/channel-base';
import { DEFAULT_START_REACTION, DwsChannel } from './dws-channel.js';
import { validateDwsProfile } from './dws-protocol.js';

export { DwsChannel };
export { DwsClient, DwsCommandError, parseDwsImEvent } from './dws-client.js';
export type {
  DwsCommandOutcome,
  DwsClientLike,
  DwsClientOptions,
  DwsIdentity,
  DwsImDispatch,
  DwsImMessage,
  DwsImMessageResult,
  DwsImSource,
  DwsImTarget,
  DwsMessageHistoryPage,
  DwsTodoTask,
} from './dws-client.js';
export {
  DwsEventProcessError,
  startDwsEventProcess,
} from './dws-event-stream.js';
export type {
  DwsEventProcessStarter,
  DwsEventSubscription,
} from './dws-event-stream.js';
export { ManagedDwsAdapter, dwsSettings } from './managed-dws-adapter.js';
export type {
  DwsReplyContext,
  DwsSendFailure,
  DwsSettings,
  ManagedDwsAdapterDeps,
  ManagedDwsAdapterOptions,
  ManagedDwsClient,
  ManagedReceipt,
} from './managed-dws-adapter.js';
export { createManagedDwsDeps } from './managed-dws-deps.js';

export const plugin: ChannelPlugin = {
  channelType: 'dws',
  displayName: 'DingTalk Workspace',
  envResolvableConfigFields: ['profile'],
  defaultSessionScope: 'chat_thread',
  management: {
    fields: [
      {
        key: 'profile',
        label: 'DWS profile',
        kind: 'string',
        envResolvable: true,
        description:
          'Exact profile name or corpId from dws profile list. Leave empty to pin the active profile at startup',
      },
      {
        key: 'groupPolicy',
        label: 'Group Policy',
        kind: 'enum',
        required: true,
        default: 'pairing',
        description:
          'Controls which DingTalk group conversations may start tasks',
        options: [
          { value: 'pairing', label: 'Pairing' },
          { value: 'allowlist', label: 'Allowlist' },
          { value: 'open', label: 'Open' },
          { value: 'disabled', label: 'Disabled' },
        ],
      },
      {
        key: 'privatePolicy',
        label: 'Private Policy',
        kind: 'enum',
        required: true,
        default: 'pairing',
        description:
          'Controls which DingTalk users may start direct-message, document-notification, and native-todo tasks',
        options: [
          { value: 'disabled', label: 'Disabled' },
          { value: 'pairing', label: 'Pairing' },
          { value: 'allowlist', label: 'Allowlist' },
          { value: 'open', label: 'Open' },
        ],
      },
      {
        key: 'allowedUsers',
        label: 'Allowed Users',
        kind: 'string-list',
        description: 'DingTalk IDs used by Allowlist and Pairing policies',
      },
      {
        key: 'quotePrivateReply',
        label: 'Quote Private Replies',
        kind: 'boolean',
        description:
          'Quote the originating direct message in the final response. Disabled by default',
      },
      {
        key: 'quoteGroupReply',
        label: 'Quote Group Replies',
        kind: 'boolean',
        description:
          'Quote the originating group message in the final response. Disabled by default',
      },
      {
        key: 'watchTodos',
        label: 'Watch Native Todos',
        kind: 'boolean',
        description:
          'Poll pending todos assigned to this DWS account and run newly assigned or changed tasks',
      },
      {
        key: 'startReaction',
        label: 'Start Reaction',
        kind: 'string',
        default: DEFAULT_START_REACTION,
        description: `DingTalk reaction emoji or name added while a task is running. Leave empty to use ${DEFAULT_START_REACTION}`,
      },
      {
        key: 'endReaction',
        label: 'End Reaction',
        kind: 'string',
        description:
          'DingTalk reaction emoji or name added after a task ends. Leave empty to disable it',
      },
    ],
    validateConfig: (config) => {
      try {
        validateDwsProfile(config['profile']);
      } catch (error) {
        return error instanceof Error
          ? error.message
          : 'DWS profile must select exactly one login profile.';
      }
      if (
        config['approvalMode'] !== undefined &&
        config['approvalMode'] !== 'default' &&
        config['approvalMode'] !== 'plan' &&
        config['approvalMode'] !== 'yolo'
      ) {
        return 'DWS channels require approvalMode "default", "plan", or "yolo".';
      }
      for (const field of [
        'watchTodos',
        'quotePrivateReply',
        'quoteGroupReply',
      ] as const) {
        if (config[field] !== undefined && typeof config[field] !== 'boolean') {
          return `DWS ${field} must be a boolean.`;
        }
      }
      for (const field of ['startReaction', 'endReaction'] as const) {
        if (config[field] !== undefined && typeof config[field] !== 'string') {
          return `DWS ${field} must be a string.`;
        }
      }
      return undefined;
    },
  },
  createChannel: (name, config, bridge, options) =>
    new DwsChannel(name, config, bridge, options),
};
