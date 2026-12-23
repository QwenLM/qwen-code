/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import type { Application } from 'express';
import {
  startDaemonInboxAgent,
  type InboxAgentAdapters,
} from '../inbox/daemon-agent.js';
import { inboxRoutes } from '../inbox/conversation-model.js';
import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  inboxAgentSettingsSchema,
} from '@qwen-code/settings/config/serve-inbox-agent-schema.js';

type AgentDeps = Parameters<typeof startDaemonInboxAgent>[1];
type BootSettings = Omit<Parameters<typeof inboxRoutes>[0], 'env'> & {
  serve?: { inboxAgent?: unknown };
};

export function mountDaemonInboxAgent(args: {
  app: Application;
  lifecycle: {
    whenAdmitted(): Promise<void>;
    addAppDrain(drain: () => Promise<void>): void;
  };
  shared: Pick<
    AgentDeps,
    'runtimeToken' | 'strictGate' | 'registry' | 'config'
  >;
  inbox: AgentDeps['inbox'];
  auditFilePath: string;
  executor: AgentDeps['executor'];
  adapters?: InboxAgentAdapters;
  isClosing(): boolean;
  liveSettingsAtBoot?: BootSettings;
  env: NodeJS.ProcessEnv;
}): void {
  const {
    app,
    lifecycle,
    shared,
    inbox,
    auditFilePath,
    executor,
    adapters,
    isClosing,
    liveSettingsAtBoot,
    env,
  } = args;
  const boot = (() => {
    if (!liveSettingsAtBoot) return undefined;
    try {
      return {
        settings: inboxAgentSettingsSchema.parse(
          liveSettingsAtBoot.serve?.inboxAgent ?? DEFAULT_INBOX_AGENT_SETTINGS,
        ),
        routes: inboxRoutes({
          modelProviders: liveSettingsAtBoot.modelProviders,
          providerProtocol: liveSettingsAtBoot.providerProtocol,
          ...(typeof liveSettingsAtBoot.fastModel === 'string'
            ? { fastModel: liveSettingsAtBoot.fastModel }
            : {}),
          env,
        }),
      };
    } catch {
      return undefined;
    }
  })();
  const routes = express.Router();
  app.use(routes);
  const agent = lifecycle.whenAdmitted().then(
    () =>
      startDaemonInboxAgent(routes, {
        ...shared,
        inbox,
        auditFilePath,
        executor,
        adapters,
        boot,
        isClosing,
      }),
    () => undefined,
  );
  lifecycle.addAppDrain(async () => (await agent)?.stop());
}
