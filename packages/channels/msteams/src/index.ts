import type { ChannelPlugin } from '@qwen-code/channel-base';
import { TeamsChannel } from './TeamsChannel.js';
import {
  ManagedTeamsAdapter,
  msteamsSettings,
} from './managed-msteams-adapter.js';
import { createManagedTeamsDeps } from './managed-msteams-deps.js';
import type { TeamsConfig } from './types.js';

export { TeamsChannel, TeamsDeliveryError } from './TeamsChannel.js';
export { FileTeamsReferenceStore } from './reference-store.js';
export { createTeamsIngress } from './ingress.js';
export {
  ManagedTeamsAdapter,
  msteamsSettings,
} from './managed-msteams-adapter.js';
export type {
  ManagedTeamsAdapterDeps,
  ManagedTeamsAdapterOptions,
  ManagedReceipt,
  TeamsManagedGroupPolicy,
  TeamsMessenger,
  TeamsSettings,
} from './managed-msteams-adapter.js';
export { createManagedTeamsDeps } from './managed-msteams-deps.js';
export {
  createManagedTeamsMessenger,
  createManagedTeamsIngress,
} from './managed-msteams-deps.js';
export {
  ManagedTeamsStateStore,
  validManagedTeamsState,
} from './managed-state.js';
export type {
  ManagedTeamsOutboundSegment,
  ManagedTeamsPendingEvent,
  ManagedTeamsState,
} from './managed-state.js';
export type { TeamsReplyContext } from './msteams-protocol.js';
export type {
  TeamsChannelOptions,
  TeamsConfig,
  TeamsCredentials,
  TeamsHost,
  TeamsPromptOutcome,
  TeamsInboundEvent,
  TeamsIngress,
  TeamsReferenceStore,
  TeamsSendContext,
  TeamsSendReceipt,
  TeamsTarget,
  TeamsWebhookRequest,
  TeamsWebhookResponse,
} from './types.js';

export const plugin: ChannelPlugin = {
  channelType: 'msteams',
  displayName: 'Microsoft Teams',
  defaultSessionScope: 'chat_thread',
  requiredConfigFields: ['appId', 'appPassword', 'tenantId', 'approvalMode'],
  createChannel: (name, config, bridge, options) =>
    new TeamsChannel(
      name,
      config as TeamsConfig & Record<string, unknown>,
      bridge,
      options,
    ),
  createManagedAdapter: (context) => {
    const settings = msteamsSettings(context.config, context.rawConfig);
    const credentials = {
      appId: settings.appId,
      appPassword: settings.appPassword,
      tenantId: settings.tenantId,
    };
    return new ManagedTeamsAdapter({
      name: context.name,
      cwd: context.cwd,
      config: context.config,
      rawConfig: context.rawConfig,
      controlPlane: context.controlPlane,
      deps: createManagedTeamsDeps(credentials),
    });
  },
};
