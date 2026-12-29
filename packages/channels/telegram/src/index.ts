export { TelegramChannel } from './TelegramAdapter.js';
export {
  ManagedTelegramAdapter,
  telegramSettings,
} from './managed-telegram-adapter.js';
export type {
  ManagedReceipt,
  ManagedTelegramAdapterDeps,
  ManagedTelegramAdapterOptions,
  TelegramReplyContext,
  TelegramSendFailure,
  TelegramSendResult,
  TelegramSettings,
} from './managed-telegram-adapter.js';
export { createManagedTelegramDeps } from './managed-telegram-deps.js';
export type { ManagedTelegramClientOptions } from './managed-telegram-deps.js';

import { TelegramChannel } from './TelegramAdapter.js';
import type { ChannelPlugin } from '@qwen-code/channel-base';

export const plugin: ChannelPlugin = {
  channelType: 'telegram',
  displayName: 'Telegram',
  requiredConfigFields: ['token'],
  createChannel: (name, config, bridge, options) =>
    new TelegramChannel(name, config, bridge, options),
};
