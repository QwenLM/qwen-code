import type { ChannelPlugin } from '@qwen-code/channel-base';
import { TeamsChannel } from './TeamsChannel.js';
import type { TeamsConfig } from './types.js';

export { TeamsChannel, TeamsDeliveryError } from './TeamsChannel.js';
export { FileTeamsReferenceStore } from './reference-store.js';
export { createTeamsIngress } from './ingress.js';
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
  createManagedAdapter: async (context) => {
    const { ManagedTeamsAdapter, msteamsSettings } = await import(
      './managed-msteams-adapter.js'
    );
    const { createManagedTeamsDeps } = await import(
      './managed-msteams-deps.js'
    );
    const settings = msteamsSettings(context.config, context.rawConfig);
    return new ManagedTeamsAdapter({
      name: context.name,
      cwd: context.cwd,
      config: context.config,
      rawConfig: context.rawConfig,
      controlPlane: context.controlPlane,
      deps: createManagedTeamsDeps({
        appId: settings.appId,
        appPassword: settings.appPassword,
        tenantId: settings.tenantId,
      }),
    });
  },
};
